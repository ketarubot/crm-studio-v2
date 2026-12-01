import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db, type DbOrTx, type Tx } from "@crm/db";
import {
  MSG,
  PodTemplateSchema,
  confirmProblems,
  estimateCalls,
  productsNeedingFeatures,
  referencesKeyHash,
  type FeatureField,
  canonicalHash,
  defaultOrder,
  evaluateStages,
  flattenSlots,
  isOrderStageSkipped,
  isSupportedLocale,
  podContentHash,
  stageFingerprint,
  validatePodStructure,
} from "@crm/domain";
import { appendAudit } from "./audit.js";
import { badRequest } from "./errors.js";
import { loadOwnedProject, type ProjectRow } from "./project-tx.js";
import { imageGateProblems, loadProjectState, toEngineSnapshot, type ProjectState } from "./snapshot.js";
import { translationStates } from "./translation-status.js";

export const BriefSchema = z
  .object({
    persona: z.enum(["gaming", "fashion", "work", "custom"]),
    persona_description: z.string().trim().max(2000).optional(),
    persona_keywords: z.string().trim().max(300).optional(),
    intensity: z.enum(["low", "medium", "high"]).default("medium"),
    goal: z.literal("제품 구매").default("제품 구매"),
  })
  .refine((b) => b.persona !== "custom" || (b.persona_description?.length ?? 0) >= 1, {
    message: "직접 작성 페르소나는 설명(1~2000자)이 필요합니다.",
    path: ["persona_description"],
  });

export const SettingsSchema = z.object({
  source_locale: z.string().default("ko-KR"),
  base_locale: z.string().default("ko-KR"),
  target_locales: z.array(z.string()).max(10).default([]),
  scoring: z
    .object({
      enabled: z.boolean().default(false),
      scope: z.array(z.enum(["candidates", "assembly"])).default(["candidates", "assembly"]),
      rubric_id: z.string().uuid().nullable().default(null),
      threshold: z.number().min(0).max(100).nullable().default(null),
    })
    .default({ enabled: false, scope: ["candidates", "assembly"], rubric_id: null, threshold: null }),
});

export const ProductInputSchema = z.object({
  key: z.string().regex(/^[a-z0-9_]{1,32}$/, "제품 키는 영문 소문자·숫자·밑줄 32자 이하여야 합니다."),
  name: z.string().trim().min(1, "제품명을 입력하세요.").max(100, "제품명은 100자 이하여야 합니다."),
  category: z.enum(["foldable_phone", "phone", "tablet", "watch", "earbuds", "laptop", "display", "appliance", "other"]),
});

export const CreateProjectSchema = z.object({
  settings: SettingsSchema.default({
    source_locale: "ko-KR",
    base_locale: "ko-KR",
    target_locales: [],
    scoring: { enabled: false, scope: ["candidates", "assembly"], rubric_id: null, threshold: null },
  }),
  brief: BriefSchema,
  products: z.array(ProductInputSchema).max(20).default([]),
  pods: z.array(PodTemplateSchema).min(1).max(100),
});
export type CreateProjectInput = z.input<typeof CreateProjectSchema>;

export function validateLocales(s: z.infer<typeof SettingsSchema>): void {
  for (const l of [s.source_locale, s.base_locale, ...s.target_locales]) {
    if (!isSupportedLocale(l)) throw badRequest(`정책 파일이 없는 로케일은 저장할 수 없습니다: ${l}`);
  }
  if (s.target_locales.includes(s.base_locale)) throw badRequest("대상 언어에 베이스 언어를 넣을 수 없습니다.");
  if (new Set(s.target_locales).size !== s.target_locales.length) throw badRequest("대상 언어가 중복되었습니다.");
}

/** 고를 수 있는 순서가 1개뿐이면 시스템이 순서를 자동 선택해 둡니다(원칙 1의 예외, B3). */
export async function ensureAutoOrderSelection(tx: Tx, state: ProjectState, actorUserId: string): Promise<void> {
  if (!isOrderStageSkipped(state.pods)) return;
  if (state.selections.order) return;
  const fp = stageFingerprint("order", {
    briefHash: state.project.briefHash,
    podContentHash: state.podContentHash,
    imageMode: state.project.imageMode,
    sourceLocale: state.project.sourceLocale,
    baseLocale: state.project.baseLocale,
    selectionHashes: {},
    podStyleRefKeys: state.podStyleRefKeys,
  })!;
  const payload = { order: defaultOrder(state.pods) };
  const [gen] = await tx
    .insert(schema.generations)
    .values({
      projectId: state.project.id,
      stage: "order",
      round: 1,
      status: "completed",
      dependsOn: fp,
      podVersion: state.podVersion,
      context: { auto: true },
      completedAt: new Date(),
    })
    .returning();
  const [variant] = await tx
    .insert(schema.variants)
    .values({
      projectId: state.project.id,
      generationId: gen!.id,
      position: 0,
      title: "고정 순서",
      strategy: "auto",
      reason: "고를 수 있는 순서가 하나뿐입니다.",
      payload,
      payloadHash: canonicalHash(payload),
    })
    .returning();
  const [sel] = await tx
    .insert(schema.selections)
    .values({
      projectId: state.project.id,
      stage: "order",
      generationId: gen!.id,
      variantId: variant!.id,
      dependsOn: fp,
      variantPayloadHash: variant!.payloadHash,
      auto: true,
      reviewerName: "시스템",
      note: MSG.orderStageSkipped,
      actorUserId: null,
    })
    .returning();
  await appendAudit(tx, {
    projectId: state.project.id,
    ownerId: state.project.ownerId,
    actorUserId,
    event: "select",
    payload: { stage: "order", selection_id: sel!.id, variant_id: variant!.id, auto: true },
  });
}

/** 새 프로젝트: 브리프·POD 구조·제품 목록을 검증하고 저장합니다. AI는 호출하지 않습니다(F-09). */
export interface CreateProjectOptions {
  inputMode?: "manual" | "preset" | "url";
  /** URL 수집으로 만든 경우의 출처(R-03) */
  source?: { url: string; fetchedAt: Date; robotsCheckedAt: Date; contentHash: string; aiCallIds: string[]; collectionId: string };
  /** 같은 트랜잭션에서 이어서 쓸 내용(수집한 제품 사진 레퍼런스 등). 제품 키 → 제품 id */
  afterInsert?: (tx: Tx, projectId: string, productIds: Map<string, string>) => Promise<void>;
}

export async function createProject(db: Db, ownerId: string, raw: unknown, opts: CreateProjectOptions = {}): Promise<ProjectRow> {
  const input = CreateProjectSchema.parse(raw);
  validateLocales(input.settings);
  const keys = input.products.map((p) => p.key);
  if (new Set(keys).size !== keys.length) throw badRequest("제품 키가 중복되었습니다.");
  validatePodStructure(input.pods, keys);
  const slots = flattenSlots(input.pods, input.settings.source_locale);

  return db.transaction(async (tx) => {
    const rubricId = input.settings.scoring.rubric_id;
    if (rubricId) {
      const [r] = await tx
        .select({ id: schema.rubrics.id })
        .from(schema.rubrics)
        .where(and(eq(schema.rubrics.id, rubricId), eq(schema.rubrics.ownerId, ownerId)));
      if (!r) throw badRequest("채점 기준을 찾을 수 없습니다.");
    }
    const brief = input.brief;
    const [project] = await tx
      .insert(schema.projects)
      .values({
        ownerId,
        sourceLocale: input.settings.source_locale,
        baseLocale: input.settings.base_locale,
        targetLocales: input.settings.target_locales,
        scoring: input.settings.scoring,
        brief,
        briefHash: canonicalHash(brief),
        currentPodVersion: 1,
      })
      .returning();
    const pid = project!.id;
    await tx.insert(schema.podStructureVersions).values({
      projectId: pid,
      version: 1,
      pods: input.pods,
      slots,
      contentHash: podContentHash(input.pods),
    });
    const productIds = new Map<string, string>();
    if (input.products.length) {
      const rows = await tx
        .insert(schema.products)
        .values(input.products.map((p, i) => ({ projectId: pid, key: p.key, ordinal: i, name: p.name, category: p.category })))
        .returning({ id: schema.products.id, key: schema.products.key });
      for (const r of rows) productIds.set(r.key, r.id);
    }
    const inputMode = opts.inputMode ?? "manual";
    const src = opts.source;
    await tx.insert(schema.projectSources).values({
      projectId: pid,
      kind: inputMode,
      url: src?.url ?? null,
      fetchedAt: src?.fetchedAt ?? null,
      robotsCheckedAt: src?.robotsCheckedAt ?? null,
      contentHash: src?.contentHash ?? canonicalHash({ pods: input.pods, products: input.products }),
      aiCallIds: src?.aiCallIds ?? null,
      collectionId: src?.collectionId ?? null,
    });
    await appendAudit(tx, {
      projectId: pid,
      ownerId,
      actorUserId: ownerId,
      event: "project_created",
      payload: { pods: input.pods.length, products: input.products.length, input_mode: inputMode },
    });
    if (opts.afterInsert) await opts.afterInsert(tx, pid, productIds);
    const state = await loadProjectState(tx, project!);
    await ensureAutoOrderSelection(tx, state, ownerId);
    await refreshListStatus(tx, project!);
    return project!;
  });
}

/** 목록용 단계·상태를 다시 계산해 저장합니다(같은 트랜잭션 안에서 호출). */
export async function refreshListStatus(tx: DbOrTx, project: ProjectRow): Promise<void> {
  const [fresh] = await tx.select().from(schema.projects).where(eq(schema.projects.id, project.id));
  const state = await loadProjectState(tx, fresh!);
  const stages = evaluateStages(toEngineSnapshot(state));
  const current = stages.find((s) => s.status !== "selected" && s.status !== "skipped");
  const [job] = await tx
    .select({ status: schema.jobs.status })
    .from(schema.jobs)
    .where(eq(schema.jobs.projectId, project.id))
    .orderBy(desc(schema.jobs.createdAt))
    .limit(1);
  await tx
    .update(schema.projects)
    .set({
      listStage: current?.stage ?? "assembly",
      listStatus: job && ["queued", "running", "waiting_retry", "failed"].includes(job.status) ? job.status : (current?.status ?? "idle"),
    })
    .where(eq(schema.projects.id, project.id));
}

/** 프로젝트 목록(F-04): 최근 수정순 */
export async function listProjects(db: Db, ownerId: string) {
  const rows = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.ownerId, ownerId))
    .orderBy(desc(schema.projects.updatedAt))
    .limit(200);
  const ids = rows.map((r) => r.id);
  const prods = ids.length
    ? await db.select({ projectId: schema.products.projectId, name: schema.products.name }).from(schema.products).where(inArray(schema.products.projectId, ids))
    : [];
  // 생성 단계를 모두 고른 프로젝트는 조립 편집 중이거나 최종 승인됨(현재 승인 행이 있으면)
  const approved = ids.length
    ? new Set(
        (await db.select({ projectId: schema.finalApprovals.projectId }).from(schema.finalApprovals).where(and(inArray(schema.finalApprovals.projectId, ids), isNull(schema.finalApprovals.invalidatedAt)))).map(
          (a) => a.projectId,
        ),
      )
    : new Set<string>();
  const afterGeneration = (r: (typeof rows)[number]) => r.listStage === "assembly" && ["idle", "ready"].includes(r.listStatus ?? "");
  return rows.map((r) => ({
    id: r.id,
    product_names: prods.filter((p) => p.projectId === r.id).map((p) => p.name),
    persona: (r.brief as { persona?: string }).persona ?? null,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
    stage: afterGeneration(r) && approved.has(r.id) ? "final" : r.listStage,
    status: afterGeneration(r) ? (approved.has(r.id) ? "approved" : "editing") : r.listStatus,
  }));
}

/** API가 돌려주는 프로젝트 뷰. 판정(단계 상태, 만료, 막힌 이유)은 서버가 계산합니다(11장 #1). */
export async function buildProjectView(db: DbOrTx, ownerId: string, projectId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const state = await loadProjectState(db, project);
  const stages = evaluateStages(toEngineSnapshot(state));
  const [job] = await db
    .select()
    .from(schema.jobs)
    .where(eq(schema.jobs.projectId, project.id))
    .orderBy(desc(schema.jobs.createdAt))
    .limit(1);
  const feedbackRows = await db
    .select()
    .from(schema.feedback)
    .where(eq(schema.feedback.projectId, project.id))
    .orderBy(desc(schema.feedback.at))
    .limit(200);
  const sources = await db
    .select()
    .from(schema.projectSources)
    .where(eq(schema.projectSources.projectId, project.id))
    .orderBy(desc(schema.projectSources.at))
    .limit(20);
  const rounds = await db
    .select({ id: schema.generations.id, stage: schema.generations.stage, round: schema.generations.round, archived_at: schema.generations.archivedAt })
    .from(schema.generations)
    .where(and(eq(schema.generations.projectId, project.id)))
    .orderBy(schema.generations.stage, schema.generations.round);

  const post = await postStageSummary(db, project);

  return {
    id: project.id,
    revision: project.revision,
    created_at: project.createdAt,
    updated_at: project.updatedAt,
    settings: {
      source_locale: project.sourceLocale,
      base_locale: project.baseLocale,
      target_locales: project.targetLocales,
      scoring: project.scoring,
      image_mode: project.imageMode,
      rag_mode: project.ragMode,
    },
    brief: project.brief,
    products: state.products.map((p) => {
      const draft = p.draftFeatureSetId ? state.featureSets.get(p.draftFeatureSetId) : undefined;
      const confirmed = p.confirmedFeatureSetId ? state.featureSets.get(p.confirmedFeatureSetId) : undefined;
      const keyHash = referencesKeyHash(state.productRefKeys[p.id] ?? []);
      const featureView = (f: typeof draft) =>
        f ? { id: f.id, phase: f.phase, fields: f.fields, uncertainties: f.uncertainties ?? "", values_hash: f.valuesHash, references_current: f.referencesKeyHash === keyHash, at: f.at } : null;
      return {
        id: p.id,
        key: p.key,
        name: p.name,
        category: p.category,
        references: state.productRefs
          .filter((r) => r.productId === p.id)
          .map((r) => ({ id: r.id, name: r.name, role: r.role, quality_warnings: r.qualityWarnings, sha256: r.blobSha256 })),
        features: {
          draft: featureView(draft),
          confirmed: featureView(confirmed),
          draft_differs: !!draft && !!confirmed && draft.valuesHash !== confirmed.valuesHash,
          confirm_problems: confirmProblems(draft ? { fields: draft.fields as FeatureField[], referencesKeyHash: draft.referencesKeyHash } : null, keyHash),
        },
      };
    }),
    pod_style_references: state.podStyleRefs.map((r) => ({ id: r.id, pod_id: r.podId, name: r.name, quality_warnings: r.qualityWarnings })),
    image_gate: imageGateProblems(state),
    products_needing_features: productsNeedingFeatures(state.pods, state.slots),
    pod_version: state.podVersion,
    pods: state.pods,
    slots: state.slots,
    estimate: estimateCalls(state.pods, state.slots),
    sources: sources.map((x) => ({ kind: x.kind, url: x.url, at: x.at })),
    stages: stages.map((s) => {
      const g = state.generations[s.stage];
      const sel = state.selections[s.stage];
      return {
        stage: s.stage,
        status: s.status,
        message: s.message ?? null,
        generation: g
          ? {
              id: g.id,
              round: g.round,
              status: g.status,
              created_at: g.createdAt,
              completed_at: g.completedAt,
              variants: g.variants.map((v) => ({
                id: v.id,
                position: v.position,
                title: v.title,
                strategy: v.strategy,
                reason: v.reason,
                payload: v.payload,
                edited_from_id: v.editedFromId,
                images: state.images
                  .filter((i) => i.variantId === v.id)
                  .map((i) => ({ id: i.id, slot_key: i.slotKey, version: i.version, status: i.status, sha256: i.blobSha256 })),
              })),
            }
          : null,
        selection: sel
          ? { id: sel.id, variant_id: sel.variantId, reviewer: sel.reviewerName, note: sel.note, auto: sel.auto, at: sel.at }
          : null,
      };
    }),
    post_stages: post,
    rounds: rounds.filter((r) => r.archived_at).map((r) => ({ id: r.id, stage: r.stage, round: r.round, archived_at: r.archived_at })),
    feedback_count: feedbackRows.length,
    job: job
      ? {
          id: job.id,
          kind: job.kind,
          stage: job.stage,
          status: job.status,
          message: job.message,
          progress: job.progress,
          error: job.errorMessage,
          created_at: job.createdAt,
          started_at: job.startedAt,
          finished_at: job.finishedAt,
        }
      : null,
  };
}

export async function listHistory(db: Db, ownerId: string, projectId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const rows = await db
    .select()
    .from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.projectId, project.id)))
    .orderBy(desc(schema.auditEvents.id))
    .limit(500);
  return rows.map((r) => ({ id: r.id, event: r.event, at: r.at, actor_user_id: r.actorUserId, payload: r.payload }));
}


/**
 * 조립·번역·최종 승인 단계의 요약(단계 레일 표시용). 파일 해시 검사는 하지 않으므로
 * 승인 가능 여부의 판정은 approvalView가 합니다.
 */
async function postStageSummary(db: DbOrTx, project: ProjectRow) {
  const [asm] = await db
    .select()
    .from(schema.assemblies)
    .where(and(eq(schema.assemblies.projectId, project.id), isNull(schema.assemblies.resetAt)));
  if (!asm) return { assembly: { exists: false, policy_issues: 0 }, translations: [], final: { approved: false } };
  const slots = await db.select({ policyIssues: schema.assemblySlots.policyIssues }).from(schema.assemblySlots).where(eq(schema.assemblySlots.assemblyId, asm.id));
  const policyIssues = slots.filter((s) => Array.isArray(s.policyIssues) && s.policyIssues.length > 0).length;
  const trs = await translationStates(db, project.id, asm, project.targetLocales);
  const [approval] = await db
    .select({ id: schema.finalApprovals.id })
    .from(schema.finalApprovals)
    .where(and(eq(schema.finalApprovals.projectId, project.id), isNull(schema.finalApprovals.invalidatedAt)));
  return {
    assembly: { exists: true, policy_issues: policyIssues },
    translations: trs.map((t) => ({ locale: t.locale, translated: !!t.translationId, confirmed: t.confirmed, stale: t.stale, unresolved: t.unresolved.length })),
    final: { approved: !!approval },
  };
}
