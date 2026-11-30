import { and, eq, isNull, max } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db, type Tx } from "@crm/db";
import {
  EXAMPLE_PROJECT,
  PodTemplateSchema,
  RUBRIC_PRESETS,
  canonicalHash,
  flattenSlots,
  podContentHash,
  validatePodStructure,
  type PodTemplate,
} from "@crm/domain";
import { appendAudit } from "./audit.js";
import { badRequest } from "./errors.js";
import { invalidate } from "./invalidate.js";
import { withProjectMutation, type ProjectRow } from "./project-tx.js";
import { BriefSchema, SettingsSchema, createProject, ensureAutoOrderSelection, refreshListStatus, validateLocales } from "./projects.js";
import { loadProjectState } from "./snapshot.js";

interface Actor {
  ownerId: string;
  actorUserId: string;
}

const rev = { expected_revision: z.number().int().optional() };

export const UpdateSettingsSchema = z.object({
  source_locale: z.string().optional(),
  base_locale: z.string().optional(),
  target_locales: z.array(z.string()).max(10).optional(),
  // 일부만 보내도 나머지 값을 기본값으로 덮어쓰지 않도록 기본값 없는 부분 스키마(보낸 키만 바꿈)
  scoring: z
    .object({
      enabled: z.boolean(),
      scope: z.array(z.enum(["candidates", "assembly"])),
      rubric_id: z.string().uuid().nullable(),
      threshold: z.number().min(0).max(100).nullable(),
    })
    .partial()
    .optional(),
  /** 과거 승인 검색(F-14): 생성 단계를 무효화하지 않습니다(지문에 넣지 않음) */
  rag_mode: z.enum(["off", "on", "ab"]).optional(),
  ...rev,
});

/** 계정의 채점 기준인지 확인(남의 기준이면 없는 것으로 취급) */
async function assertOwnRubric(tx: Tx, ownerId: string, rubricId: string | null | undefined) {
  if (!rubricId) return;
  const [r] = await tx
    .select({ id: schema.rubrics.id })
    .from(schema.rubrics)
    .where(and(eq(schema.rubrics.id, rubricId), eq(schema.rubrics.ownerId, ownerId), isNull(schema.rubrics.archivedAt)));
  if (!r) throw badRequest("채점 기준을 찾을 수 없습니다.");
}

/** 새 POD 구조 버전을 저장하고 현재 버전으로 지정합니다. */
async function writePodVersion(tx: Tx, project: ProjectRow, pods: PodTemplate[], sourceLocale: string): Promise<number> {
  const [row] = await tx
    .select({ n: max(schema.podStructureVersions.version) })
    .from(schema.podStructureVersions)
    .where(eq(schema.podStructureVersions.projectId, project.id));
  const version = (row?.n ?? 0) + 1;
  await tx.insert(schema.podStructureVersions).values({
    projectId: project.id,
    version,
    pods,
    slots: flattenSlots(pods, sourceLocale),
    contentHash: podContentHash(pods),
  });
  await tx.update(schema.projects).set({ currentPodVersion: version }).where(eq(schema.projects.id, project.id));
  return version;
}

/** 무효화 뒤 프로젝트를 다시 읽어 자동 순서 선택(POD 1개 등)과 목록 상태를 맞춥니다. */
async function afterStructureChange(tx: Tx, projectId: string, actorUserId: string) {
  const [fresh] = await tx.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  await ensureAutoOrderSelection(tx, await loadProjectState(tx, fresh!), actorUserId);
  await refreshListStatus(tx, fresh!);
}

/**
 * 언어·채점 설정(R-02, R-07).
 * - 원문·베이스 언어 변경: 구조 변경처럼 모든 생성 단계 무효화 + 슬롯 길이 기준 재계산(사용자 결정)
 * - 대상 언어에서 뺀 언어: 그 언어 번역 보관(9장)
 * - 채점 설정·과거 승인 검색(rag_mode): 무효화 없음
 */
export async function updateSettings(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = UpdateSettingsSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const before = {
      source_locale: project.sourceLocale,
      base_locale: project.baseLocale,
      target_locales: project.targetLocales,
      scoring: project.scoring as z.infer<typeof SettingsSchema>["scoring"],
      rag_mode: project.ragMode,
    };
    const after = {
      source_locale: input.source_locale ?? before.source_locale,
      base_locale: input.base_locale ?? before.base_locale,
      target_locales: input.target_locales ?? before.target_locales,
      scoring: { ...before.scoring, ...(input.scoring ?? {}) },
      rag_mode: input.rag_mode ?? before.rag_mode,
    };
    validateLocales(after);
    await assertOwnRubric(tx, actor.ownerId, after.scoring.rubric_id);
    if (canonicalHash(before) === canonicalHash(after)) return { changed: false };

    const removed = before.target_locales.filter((l) => !after.target_locales.includes(l));
    const baseChanged = before.source_locale !== after.source_locale || before.base_locale !== after.base_locale;
    const state = await loadProjectState(tx, project);
    if (baseChanged) await invalidate(tx, state, { kind: "base_locale_changed", removedTargets: removed }, actor);
    else if (removed.length) await invalidate(tx, state, { kind: "locales_changed", removed }, actor);

    await tx
      .update(schema.projects)
      .set({ sourceLocale: after.source_locale, baseLocale: after.base_locale, targetLocales: after.target_locales, scoring: after.scoring, ragMode: after.rag_mode })
      .where(eq(schema.projects.id, project.id));
    if (before.source_locale !== after.source_locale) await writePodVersion(tx, project, state.pods, after.source_locale);
    await appendAudit(tx, { projectId: project.id, ownerId: actor.ownerId, actorUserId: actor.actorUserId, event: "settings_updated", payload: { before, after } });
    await afterStructureChange(tx, project.id, actor.actorUserId);
    return { changed: true };
  });
}

export const UpdateBriefSchema = z.object({ brief: BriefSchema, ...rev });

/** 브리프 수정(F-09): revision+1, 모든 생성 단계 보관(brief_updated) */
export async function updateBrief(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = UpdateBriefSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const hash = canonicalHash(input.brief);
    if (hash === project.briefHash) return { changed: false };
    const state = await loadProjectState(tx, project);
    await invalidate(tx, state, { kind: "brief_or_pods_saved" }, actor);
    await tx.update(schema.projects).set({ brief: input.brief, briefHash: hash }).where(eq(schema.projects.id, project.id));
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "brief_updated",
      payload: { before: project.brief, after: input.brief },
    });
    await afterStructureChange(tx, project.id, actor.actorUserId);
    return { changed: true };
  });
}

export const UpdatePodsSchema = z.object({ pods: z.array(PodTemplateSchema).min(1).max(100), ...rev });

/** POD 구조 저장·확정(R-01): 새 버전, 모든 생성 단계 보관(pods_updated). 제품 추가·삭제는 새 프로젝트로(F-09). */
export async function updatePods(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = UpdatePodsSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    validatePodStructure(input.pods, state.products.map((p) => p.key));
    if (podContentHash(input.pods) === state.podContentHash) return { changed: false, version: state.podVersion };
    await invalidate(tx, state, { kind: "brief_or_pods_saved" }, actor);
    const version = await writePodVersion(tx, project, input.pods, project.sourceLocale);
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "pods_updated",
      payload: { before_version: state.podVersion, version, pods: input.pods.length },
    });
    await afterStructureChange(tx, project.id, actor.actorUserId);
    return { changed: true, version };
  });
}

/** 프리셋 채점 기준을 계정에 하나 만들어 둡니다(이미 있으면 재사용). */
export async function ensurePresetRubric(db: Db, ownerId: string, presetKey: string): Promise<string> {
  const preset = RUBRIC_PRESETS.find((r) => r.key === presetKey);
  if (!preset) throw badRequest("채점 기준 프리셋을 찾을 수 없습니다.");
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: schema.rubrics.id })
      .from(schema.rubrics)
      .where(and(eq(schema.rubrics.ownerId, ownerId), eq(schema.rubrics.presetKey, presetKey), isNull(schema.rubrics.archivedAt)))
      .limit(1);
    if (existing) return existing.id;
    const [rubric] = await tx.insert(schema.rubrics).values({ ownerId, name: preset.name, presetKey, currentVersion: 1 }).returning();
    await tx.insert(schema.rubricVersions).values({
      rubricId: rubric!.id,
      version: 1,
      scope: preset.scope,
      criteria: preset.criteria,
      contentHash: canonicalHash({ scope: preset.scope, criteria: preset.criteria }),
    });
    return rubric!.id;
  });
}

/** "예제로 시작"(R-05): 예제 제품·POD 구조·페르소나·채점 기준·배치가 채워진 프로젝트. 채점은 기본값대로 꺼 둡니다. */
export async function createExampleProject(db: Db, ownerId: string) {
  const rubricId = await ensurePresetRubric(db, ownerId, EXAMPLE_PROJECT.rubricPresetKey);
  return createProject(
    db,
    ownerId,
    {
      settings: { ...EXAMPLE_PROJECT.settings, scoring: { enabled: false, scope: ["candidates", "assembly"], rubric_id: rubricId, threshold: 70 } },
      brief: EXAMPLE_PROJECT.brief,
      products: EXAMPLE_PROJECT.products,
      pods: EXAMPLE_PROJECT.pods,
    },
    { inputMode: "preset" },
  );
}
