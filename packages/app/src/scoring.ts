import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db, type DbOrTx } from "@crm/db";
import {
  MSG,
  RUBRIC_PRESETS,
  RubricBodySchema,
  SCORE_SCHEMA,
  buildScorePrompt,
  canonicalHash,
  criteriaFor,
  parseScore,
  rubricContentHash,
  type Criterion,
  type Stage,
} from "@crm/domain";
import { renderEmail } from "@crm/email";
import { appendAudit } from "./audit.js";
import { buildEmailModel, currentAssembly, type AssemblyRow } from "./assembly.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { isUuid, loadOwnedProject, type ProjectRow } from "./project-tx.js";
import { loadProjectState, type ProjectState } from "./snapshot.js";
import { translationStates } from "./translation-status.js";
import { ProviderError, type AiCallRecord, type BlobStore, type PodRasterizer, type TextModel } from "./ports.js";

interface Actor {
  ownerId: string;
  actorUserId: string;
}

// ───────── 채점 기준(계정 단위) ─────────

async function currentVersion(db: DbOrTx, rubricId: string) {
  const [r] = await db.select().from(schema.rubrics).where(eq(schema.rubrics.id, rubricId));
  if (!r) return null;
  const [v] = await db.select().from(schema.rubricVersions).where(and(eq(schema.rubricVersions.rubricId, rubricId), eq(schema.rubricVersions.version, r.currentVersion)));
  return v ? { rubric: r, version: v, criteria: v.criteria as Criterion[] } : null;
}

export async function listRubrics(db: Db, ownerId: string) {
  const rows = await db.select().from(schema.rubrics).where(and(eq(schema.rubrics.ownerId, ownerId), isNull(schema.rubrics.archivedAt))).orderBy(desc(schema.rubrics.createdAt));
  const out = [];
  for (const r of rows) {
    const cv = await currentVersion(db, r.id);
    out.push({ id: r.id, name: r.name, preset_key: r.presetKey, version: r.currentVersion, scope: cv?.version.scope ?? [], criteria: cv?.criteria ?? [] });
  }
  return { rubrics: out, presets: RUBRIC_PRESETS.map((p) => ({ key: p.key, name: p.name, criteria: p.criteria.map((c) => c.name) })) };
}

const RubricAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), body: RubricBodySchema }),
  z.object({ action: z.literal("copy_preset"), preset_key: z.string() }),
  z.object({ action: z.literal("update"), rubric_id: z.string(), body: RubricBodySchema }),
  z.object({ action: z.literal("archive"), rubric_id: z.string() }),
]);

/** 채점 기준 만들기·프리셋 복사·수정(새 버전, 이전 버전 점수와 비교하지 않음)·보관 */
export async function saveRubric(db: Db, ownerId: string, raw: unknown) {
  const input = RubricAction.parse(raw);
  return db.transaction(async (tx) => {
    if (input.action === "create" || input.action === "copy_preset") {
      const preset = input.action === "copy_preset" ? RUBRIC_PRESETS.find((p) => p.key === input.preset_key) : null;
      if (input.action === "copy_preset" && !preset) throw badRequest("채점 기준 프리셋을 찾을 수 없습니다.");
      const body = input.action === "create" ? input.body : { name: `${preset!.name} (복사본)`, scope: preset!.scope, criteria: preset!.criteria };
      if (new Set(body.criteria.map((c) => c.id)).size !== body.criteria.length) throw badRequest("기준 id가 중복되었습니다.");
      const [r] = await tx.insert(schema.rubrics).values({ ownerId, name: body.name, presetKey: null, currentVersion: 1 }).returning();
      await tx.insert(schema.rubricVersions).values({ rubricId: r!.id, version: 1, scope: body.scope, criteria: body.criteria, contentHash: rubricContentHash(body) });
      return { id: r!.id, version: 1 };
    }
    if (!isUuid(input.rubric_id)) throw notFound("채점 기준을 찾을 수 없습니다.");
    const [r] = await tx.select().from(schema.rubrics).where(and(eq(schema.rubrics.id, input.rubric_id), eq(schema.rubrics.ownerId, ownerId))).for("update");
    if (!r) throw notFound("채점 기준을 찾을 수 없습니다.");
    if (input.action === "archive") {
      await tx.update(schema.rubrics).set({ archivedAt: new Date() }).where(eq(schema.rubrics.id, r.id));
      return { id: r.id, version: r.currentVersion };
    }
    if (new Set(input.body.criteria.map((c) => c.id)).size !== input.body.criteria.length) throw badRequest("기준 id가 중복되었습니다.");
    const version = r.currentVersion + 1;
    await tx.insert(schema.rubricVersions).values({ rubricId: r.id, version, scope: input.body.scope, criteria: input.body.criteria, contentHash: rubricContentHash(input.body) });
    await tx.update(schema.rubrics).set({ name: input.body.name, currentVersion: version }).where(eq(schema.rubrics.id, r.id));
    return { id: r.id, version };
  });
}

// ───────── 채점 ─────────

const exportSrc = { image: (_id: string, sha: string) => `images/${sha}`, blob: (sha: string) => `images/${sha}` };

/** 조립본 내용 해시(언어별). 승인 판정의 점수선 비교와 같은 계산을 씁니다. */
export async function assemblyContentHash(db: DbOrTx, state: ProjectState, asm: AssemblyRow, locale: string): Promise<string> {
  const texts = locale === state.project.baseLocale ? undefined : ((await translationStates(db, state.project.id, asm, [locale]))[0]?.texts ?? undefined);
  const { model } = await buildEmailModel(db, state, asm, { locale, src: exportSrc, ...(texts ? { texts } : {}) });
  return canonicalHash(model);
}

function candidateContent(state: ProjectState, stage: Stage, payload: Record<string, unknown>): string {
  const label = (id: string) => state.pods.find((p) => p.id === id)?.label ?? id;
  if (stage === "order") return (payload.order as string[]).map((id, i) => `${i + 1}. ${label(id)}`).join("\n");
  if (stage === "copy") {
    const slots = (payload.slots ?? {}) as Record<string, string>;
    return [`메일 제목: ${payload.subject ?? ""}`, ...Object.entries(slots).map(([k, v]) => `${k}: ${v}`)].join("\n");
  }
  const slots = (payload.slots ?? {}) as Record<string, { prompt: string }>;
  return Object.entries(slots).map(([k, v]) => `${k}: ${v.prompt}`).join("\n");
}

async function blobImage(db: DbOrTx, blobs: BlobStore, sha: string) {
  const [b] = await db.select().from(schema.blobs).where(eq(schema.blobs.sha256, sha));
  return b ? { mime: b.mime, data: await blobs.get(b.storageKey) } : null;
}

async function recordCalls(db: DbOrTx, ownerId: string, projectId: string, jobId: string | null, targetKind: string, targetId: string | null, calls: AiCallRecord[]) {
  if (!calls.length) return null;
  const rows = await db
    .insert(schema.aiCalls)
    .values(calls.map((c) => ({ ownerId, projectId, jobId, purpose: "score", targetKind, targetId, provider: c.provider, model: c.model, promptSha256: c.promptSha256, responseId: c.responseId ?? null, usage: c.usage ?? null, outcome: c.outcome, errorCode: c.errorCode ?? null, durationMs: c.durationMs ?? null })))
    .returning({ id: schema.aiCalls.id });
  return rows.at(-1)?.id ?? null;
}

export const ScoreSchema = z.object({
  target: z.discriminatedUnion("kind", [z.object({ kind: z.literal("candidate"), variant_id: z.string() }), z.object({ kind: z.literal("assembly"), locale: z.string().optional() })]),
});

interface ScoreDeps {
  db: DbOrTx;
  scorer: TextModel | null;
  blobs: BlobStore;
  rasterizer?: PodRasterizer | null;
  jobId?: string | null;
}

/** 채점 1건: 후보마다 따로(순서 편향 방지), 또는 조립본(언어별). 기준 버전·내용 해시·모델을 기록합니다. */
async function scoreOne(d: ScoreDeps, project: ProjectRow, actorUserId: string | null, target: z.infer<typeof ScoreSchema>["target"]) {
  const { db } = d;
  if (!d.scorer) throw new AppError(503, MSG.providerNotConfigured, "not_configured");
  const scoring = project.scoring as { enabled?: boolean; rubric_id?: string | null; scope?: string[] };
  if (!scoring.enabled) throw badRequest("프로젝트 설정에서 채점을 켜야 합니다.");
  if (!scoring.rubric_id) throw badRequest("프로젝트 설정에서 채점 기준을 먼저 고르세요.");
  const cv = await currentVersion(db, scoring.rubric_id);
  if (!cv) throw badRequest("채점 기준을 찾을 수 없습니다.");
  const state = await loadProjectState(db, project);
  let content: string;
  let contentHash: string;
  let criteria: Criterion[];
  let images: { mime: string; data: Uint8Array }[] = [];
  let stage: Stage | null = null;
  let locale: string | null = null;
  let variantId: string | null = null;
  if (target.kind === "candidate") {
    const gen = (["order", "copy", "image"] as Stage[]).map((s) => [s, state.generations[s]] as const).find(([, g]) => g?.variants.some((v) => v.id === target.variant_id));
    if (!gen) throw notFound(MSG.variantNotFound);
    stage = gen[0];
    const v = gen[1]!.variants.find((x) => x.id === target.variant_id)!;
    variantId = v.id;
    const imgs = state.images.filter((i) => i.variantId === v.id && i.blobSha256);
    content = candidateContent(state, stage, v.payload as Record<string, unknown>);
    contentHash = canonicalHash({ payload: v.payloadHash, images: imgs.map((i) => i.blobSha256).sort() });
    criteria = criteriaFor(cv.criteria, stage);
    if (stage === "image") images = (await Promise.all(imgs.map((i) => blobImage(db, d.blobs, i.blobSha256!)))).filter((x): x is NonNullable<typeof x> => !!x);
  } else {
    const asm = await currentAssembly(db, project.id);
    if (!asm) throw badRequest("조립본이 없습니다.");
    locale = target.locale ?? project.baseLocale;
    if (locale !== project.baseLocale && !project.targetLocales.includes(locale)) throw badRequest("대상 언어가 아닙니다.");
    const texts = locale === project.baseLocale ? undefined : ((await translationStates(db, project.id, asm, [locale]))[0]?.texts ?? undefined);
    if (locale !== project.baseLocale && !texts) throw badRequest(`${locale} 번역이 없습니다.`);
    const { model } = await buildEmailModel(db, state, asm, { locale, src: { image: (_i, sha) => `sha:${sha}`, blob: (sha) => `sha:${sha}` }, ...(texts ? { texts } : {}) });
    content = [`메일 제목: ${model.subject}`, ...model.pods.map((p) => `[${state.pods.find((x) => x.id === p.id)?.label ?? p.id} · ${p.mode}/${p.layout}] ${[...p.copy, ...(p.items ?? []).flatMap((i) => i.copy)].map((c) => c.text).join(" / ")}`)].join("\n");
    contentHash = await assemblyContentHash(db, state, asm, locale);
    criteria = criteriaFor(cv.criteria, "assembly");
    if (d.rasterizer) {
      for (const p of model.pods)
        for (const im of [...p.images, ...(p.items ?? []).flatMap((i) => i.images)]) {
          const b = await blobImage(db, d.blobs, im.src.replace(/^sha:/, ""));
          im.src = b ? `data:${b.mime};base64,${Buffer.from(b.data).toString("base64")}` : "";
        }
      const shot = await d.rasterizer.rasterize(renderEmail(model, { target: "export" }), 600, 1);
      images = [{ mime: "image/png", data: shot.png }];
    }
  }
  if (!criteria.length) throw badRequest("이 대상에 적용할 채점 기준이 없습니다.");
  const persona = (project.brief as { persona?: string }).persona;
  const prompt = buildScorePrompt(criteria, content, `페르소나: ${persona ?? ""}, 단계: ${stage ?? "조립본"}${locale ? `, 언어: ${locale}` : ""}`);
  const targetKind = target.kind === "candidate" ? "variant" : "assembly";
  let out;
  try {
    out = await d.scorer.generateJson({ purpose: "score", system: prompt.system, user: prompt.user, schemaName: "score", schema: SCORE_SCHEMA, ...(images.length ? { images } : {}) });
  } catch (err) {
    if (err instanceof ProviderError) {
      await recordCalls(db, project.ownerId, project.id, d.jobId ?? null, targetKind, variantId, err.calls);
      throw new AppError(err.kind === "rate_limited" ? 429 : 502, err.message, err.kind);
    }
    throw err;
  }
  const parsed = parseScore(criteria, out.data);
  if ("problems" in parsed) {
    const last = out.calls.at(-1);
    if (last) ((last.outcome = "invalid"), (last.errorCode = "validation"));
    await recordCalls(db, project.ownerId, project.id, d.jobId ?? null, targetKind, variantId, out.calls);
    throw badRequest(`채점 결과가 올바르지 않습니다: ${parsed.problems[0]}`);
  }
  const aiCallId = await recordCalls(db, project.ownerId, project.id, d.jobId ?? null, targetKind, variantId, out.calls);
  const [row] = await db
    .insert(schema.scores)
    .values({
      projectId: project.id,
      targetKind: target.kind,
      stage,
      variantId,
      locale,
      contentHash,
      rubricId: cv.rubric.id,
      rubricVersion: cv.version.version,
      rubricContentHash: cv.version.contentHash,
      model: d.scorer.model,
      criteria: parsed.criteria,
      total: String(parsed.total),
      aiCallId: aiCallId!,
    })
    .returning();
  await appendAudit(db, { projectId: project.id, ownerId: project.ownerId, actorUserId, event: "score_recorded", payload: { score_id: row!.id, target: target.kind, stage, variant_id: variantId, locale, total: parsed.total, rubric_version: cv.version.version } });
  return { id: row!.id, total: parsed.total, criteria: parsed.criteria };
}

/** 채점 버튼(동기): 후보 또는 조립본. 점수가 재생성을 자동으로 시작하지는 않습니다. */
export async function scoreTarget(db: Db, scorer: TextModel | null, blobs: BlobStore, rasterizer: PodRasterizer | null, actor: Actor, projectId: string, raw: unknown) {
  const input = ScoreSchema.parse(raw);
  const project = await loadOwnedProject(db, actor.ownerId, projectId);
  return scoreOne({ db, scorer, blobs, rasterizer }, project, actor.actorUserId, input.target);
}

/** 생성 직후 후보마다 따로 자동 채점(켜 둔 경우). 실패해도 생성 결과는 그대로 둡니다. */
export async function autoScoreCandidates(d: ScoreDeps, project: ProjectRow, variantIds: string[]): Promise<number> {
  const scoring = project.scoring as { enabled?: boolean; rubric_id?: string | null; scope?: string[] };
  if (!d.scorer || !scoring.enabled || !scoring.rubric_id || !(scoring.scope ?? []).includes("candidates")) return 0;
  let n = 0;
  for (const id of variantIds) {
    try {
      await scoreOne(d, project, null, { kind: "candidate", variant_id: id });
      n++;
    } catch {
      /* 채점 실패는 생성 결과에 영향을 주지 않음(호출 기록은 남김) */
    }
  }
  return n;
}

/** 점수 보기: 내용이나 기준이 바뀌면 "이전 버전 기준"(stale) */
export async function scoresView(db: Db, ownerId: string, projectId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const state = await loadProjectState(db, project);
  const scoring = project.scoring as { enabled?: boolean; rubric_id?: string | null; threshold?: number | null; scope?: string[] };
  const rows = await db.select().from(schema.scores).where(eq(schema.scores.projectId, project.id)).orderBy(desc(schema.scores.at)).limit(200);
  const cv = scoring.rubric_id ? await currentVersion(db, scoring.rubric_id) : null;
  const asm = await currentAssembly(db, project.id);
  const asmHashes: Record<string, string> = {};
  if (asm) for (const l of [project.baseLocale, ...project.targetLocales]) asmHashes[l] = await assemblyContentHash(db, state, asm, l).catch(() => "");
  const variantHash = (id: string) => {
    for (const s of ["order", "copy", "image"] as Stage[]) {
      const v = state.generations[s]?.variants.find((x) => x.id === id);
      if (v) return canonicalHash({ payload: v.payloadHash, images: state.images.filter((i) => i.variantId === v.id && i.blobSha256).map((i) => i.blobSha256).sort() });
    }
    return null;
  };
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const key = r.targetKind === "candidate" ? `c:${r.variantId}` : `a:${r.locale}`;
    if (!latest.has(key)) latest.set(key, r);
  }
  return {
    enabled: !!scoring.enabled,
    threshold: scoring.threshold ?? null,
    scope: scoring.scope ?? [],
    rubric: cv ? { id: cv.rubric.id, name: cv.rubric.name, version: cv.version.version } : null,
    scores: [...latest.values()].map((r) => {
      const current = r.targetKind === "candidate" ? variantHash(r.variantId!) : asmHashes[r.locale ?? ""];
      const stale = r.contentHash !== current || !cv || r.rubricId !== cv.rubric.id || r.rubricVersion !== cv.version.version;
      return { id: r.id, target_kind: r.targetKind, variant_id: r.variantId, locale: r.locale, stage: r.stage, total: Number(r.total), criteria: r.criteria, model: r.model, rubric_version: r.rubricVersion, at: r.at, stale, below_threshold: scoring.threshold != null && Number(r.total) < scoring.threshold };
    }),
  };
}
