/**
 * 운영·측정 리포트(F-43, F-44). 읽기 전용이며 AI를 부르지 않습니다. 계정(소유자) 단위, 프로젝트로 좁힐 수 있습니다.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { schema, type Db } from "@crm/db";
import { abReport, type AbArmStats, type AbSelection } from "@crm/domain";
import { loadOwnedProject } from "./project-tx.js";

/** 단가 파일 형식: { "<model>": { "input_per_1m": 1.25, "output_per_1m": 10, "per_call": 0.04 } } (통화는 파일 기준) */
export type PriceTable = Record<string, { input_per_1m?: number; output_per_1m?: number; per_call?: number }>;

const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const ratio = (n: number, d: number) => (d ? round(n / d) : null);
function stat(xs: number[]) {
  if (!xs.length) return { count: 0, avg: null, p50: null, max: null };
  const s = [...xs].sort((a, b) => a - b);
  return { count: s.length, avg: Math.round(s.reduce((n, x) => n + x, 0) / s.length), p50: s[Math.floor((s.length - 1) / 2)]!, max: s.at(-1)! };
}
function tokens(usage: unknown): { input: number; output: number } {
  const u = (usage ?? {}) as Record<string, unknown>;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  return { input: n("input_tokens") || n("prompt_tokens") || n("promptTokenCount"), output: n("output_tokens") || n("completion_tokens") || n("candidatesTokenCount") };
}

async function scopeProjects(db: Db, ownerId: string, projectId?: string | null): Promise<string[]> {
  if (projectId) return [(await loadOwnedProject(db, ownerId, projectId)).id];
  const rows = await db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.ownerId, ownerId));
  return rows.map((r) => r.id);
}

/** F-43 품질·비용·속도 */
export async function qualityReport(db: Db, ownerId: string, opts: { projectId?: string | null; prices?: PriceTable | null } = {}) {
  const pids = await scopeProjects(db, ownerId, opts.projectId);
  const empty = !pids.length;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inP = (col: any) => (empty ? sql`false` : inArray(col, pids));

  const calls = empty
    ? []
    : await db
        .select({ purpose: schema.aiCalls.purpose, model: schema.aiCalls.model, provider: schema.aiCalls.provider, outcome: schema.aiCalls.outcome, usage: schema.aiCalls.usage, durationMs: schema.aiCalls.durationMs, responseId: schema.aiCalls.responseId, attempt: schema.aiCalls.attempt })
        .from(schema.aiCalls)
        .where(and(eq(schema.aiCalls.ownerId, ownerId), inArray(schema.aiCalls.projectId, pids)));
  const gens = empty ? [] : await db.select({ stage: schema.generations.stage, status: schema.generations.status, diversity: schema.generations.diversity, timing: schema.generations.timing }).from(schema.generations).where(inP(schema.generations.projectId));
  const fb = empty ? [] : await db.select({ verdict: schema.feedback.verdict }).from(schema.feedback).where(inP(schema.feedback.projectId));
  const edited = empty ? [] : await db.select({ id: schema.variants.id }).from(schema.variants).where(and(inP(schema.variants.projectId), isNotNull(schema.variants.editedFromId)));
  const asmEdits = empty ? [] : await db.select({ target: schema.assemblyEdits.target }).from(schema.assemblyEdits).where(inP(schema.assemblyEdits.projectId));
  const jobs = empty ? [] : await db.select({ kind: schema.jobs.kind, status: schema.jobs.status }).from(schema.jobs).where(inP(schema.jobs.projectId));
  const reviews = empty ? [] : await db.select({ imageId: schema.imageReviews.imageId, status: schema.imageReviews.status }).from(schema.imageReviews).where(inP(schema.imageReviews.projectId));
  const imgs = empty ? [] : await db.select({ id: schema.images.id, supersededAt: schema.images.supersededAt, durationMs: schema.images.durationMs, reason: schema.images.regenerationReason }).from(schema.images).where(inP(schema.images.projectId));
  const acks = empty ? [] : await db.select({ ref: schema.acknowledgements.targetRef, kind: schema.acknowledgements.targetKind }).from(schema.acknowledgements).where(inP(schema.acknowledgements.projectId));
  const slots = empty ? [] : await db.select({ issues: schema.assemblySlots.policyIssues }).from(schema.assemblySlots).where(and(inP(schema.assemblySlots.projectId), eq(schema.assemblySlots.kind, "copy")));
  const scores = empty ? [] : await db.select({ total: schema.scores.total, targetKind: schema.scores.targetKind }).from(schema.scores).where(inP(schema.scores.projectId));
  const segs = empty
    ? []
    : await db
        .select({ det: schema.translationSegments.deterministicIssues, ai: schema.translationSegments.aiIssues })
        .from(schema.translationSegments)
        .innerJoin(schema.translations, eq(schema.translations.id, schema.translationSegments.translationId))
        .where(and(inP(schema.translationSegments.projectId), sql`${schema.translations.archivedAt} is null`));

  // 품질
  const genCalls = calls.filter((c) => c.purpose.startsWith("generate."));
  const retriesBy = (reason: string) => genCalls.filter((c) => (c.attempt as { reason?: string } | null)?.reason === reason).length;
  const divs = gens.map((g) => g.diversity as { max_similarity?: number; passed?: boolean } | null).filter((d): d is { max_similarity?: number; passed?: boolean } => !!d);
  const verdicts = { keep: 0, revise: 0, reject: 0 } as Record<string, number>;
  for (const f of fb) verdicts[f.verdict] = (verdicts[f.verdict] ?? 0) + 1;
  // AI 검사 fail/error가 난 이미지: 확인함으로 넘긴 비율과 재생성한 비율(사람 검수 불일치 지표를 대신함)
  const flagged = [...new Set(reviews.filter((r) => r.status === "fail" || r.status === "error").map((r) => r.imageId))];
  const ackedRefs = new Set(acks.filter((a) => a.kind === "product_check").map((a) => a.ref));
  const superseded = new Set(imgs.filter((i) => i.supersededAt).map((i) => i.id));
  const scoreBuckets = { "0-49": 0, "50-69": 0, "70-84": 0, "85-100": 0 } as Record<string, number>;
  for (const s of scores) {
    const t = Number(s.total);
    scoreBuckets[t < 50 ? "0-49" : t < 70 ? "50-69" : t < 85 ? "70-84" : "85-100"]!++;
  }

  // 비용: response_id가 같은 호출(복제 프로젝트)은 한 번만 셉니다
  const seen = new Set<string>();
  const byModel = new Map<string, { provider: string; model: string; calls: number; input_tokens: number; output_tokens: number; failed: number }>();
  const byPurpose = new Map<string, { purpose: string; calls: number; input_tokens: number; output_tokens: number; durations: number[] }>();
  let duplicates = 0;
  for (const c of calls) {
    if (c.responseId) {
      if (seen.has(c.responseId)) {
        duplicates++;
        continue;
      }
      seen.add(c.responseId);
    }
    const t = tokens(c.usage);
    const m = byModel.get(c.model) ?? { provider: c.provider, model: c.model, calls: 0, input_tokens: 0, output_tokens: 0, failed: 0 };
    m.calls++;
    m.input_tokens += t.input;
    m.output_tokens += t.output;
    if (c.outcome !== "ok") m.failed++;
    byModel.set(c.model, m);
    const key = c.purpose.split(".")[0]!;
    const p = byPurpose.get(key) ?? { purpose: key, calls: 0, input_tokens: 0, output_tokens: 0, durations: [] };
    p.calls++;
    p.input_tokens += t.input;
    p.output_tokens += t.output;
    if (c.durationMs != null) p.durations.push(c.durationMs);
    byPurpose.set(key, p);
  }
  const models = [...byModel.values()].map((m) => {
    const price = opts.prices?.[m.model];
    const amount = price ? round(((price.input_per_1m ?? 0) * m.input_tokens + (price.output_per_1m ?? 0) * m.output_tokens) / 1e6 + (price.per_call ?? 0) * m.calls, 4) : null;
    return { ...m, amount };
  });

  const genDur = (stage: string) => stat(gens.filter((g) => g.stage === stage).map((g) => (g.timing as { duration_ms?: number } | null)?.duration_ms).filter((x): x is number => typeof x === "number"));
  return {
    scope: { projects: pids.length, project_id: opts.projectId ?? null },
    quality: {
      generations: gens.length,
      generation_calls: genCalls.length,
      validation_retries: retriesBy("invalid"),
      duplicate_retries: retriesBy("duplicate"),
      diversity_retries: retriesBy("diversity"),
      invalid_call_ratio: ratio(genCalls.filter((c) => c.outcome === "invalid").length, genCalls.length),
      diversity: { measured: divs.length, failed: divs.filter((d) => d.passed === false).length, avg_max_similarity: divs.length ? round(divs.reduce((n, d) => n + (d.max_similarity ?? 0), 0) / divs.length, 3) : null },
      feedback: verdicts,
      manual_edits: { in_stage: edited.length, assembly: asmEdits.length },
      jobs: { total: jobs.length, failed: jobs.filter((j) => j.status === "failed").length, waiting_retry: jobs.filter((j) => j.status === "waiting_retry").length },
      image_checks: {
        flagged: flagged.length,
        acknowledged_ratio: ratio(flagged.filter((id) => ackedRefs.has(`image:${id}`)).length, flagged.length),
        regenerated_ratio: ratio(flagged.filter((id) => superseded.has(id)).length, flagged.length),
      },
      copy_policy_issues: slots.reduce((n, s) => n + ((s.issues as string[] | null)?.length ?? 0), 0),
      scores: { count: scores.length, buckets: scoreBuckets },
      translation_issues: segs.reduce((n, s) => n + ((s.det as unknown[]).length ?? 0) + ((s.ai as unknown[]).length ?? 0), 0),
    },
    cost: {
      calls: calls.length - duplicates,
      duplicate_calls_skipped: duplicates,
      priced: !!opts.prices,
      models,
      total_amount: opts.prices ? round(models.reduce((n, m) => n + (m.amount ?? 0), 0), 4) : null,
    },
    speed: {
      generation_ms: { order: genDur("order"), copy: genDur("copy"), image: genDur("image") },
      image_render_ms: stat(imgs.map((i) => i.durationMs).filter((x): x is number => typeof x === "number")),
      calls_ms: [...byPurpose.values()].map((p) => ({ purpose: p.purpose, calls: p.calls, input_tokens: p.input_tokens, output_tokens: p.output_tokens, ...stat(p.durations) })),
    },
  };
}

/** F-44 RAG A/B: ab 묶음에서 사람이 고른 것만 비교합니다(자동 선택 제외). 배정은 화면에 보여 주지 않고 리포트에만 씁니다. */
export async function ragAbReport(db: Db, ownerId: string, opts: { projectId?: string | null } = {}) {
  const pids = await scopeProjects(db, ownerId, opts.projectId);
  const gens = pids.length
    ? await db
        .select({ id: schema.generations.id, rag: schema.generations.rag })
        .from(schema.generations)
        .where(and(inArray(schema.generations.projectId, pids), sql`${schema.generations.rag} ->> 'mode' = 'ab'`))
    : [];
  const ids = gens.map((g) => g.id);
  const vars = ids.length ? await db.select({ id: schema.variants.id, generationId: schema.variants.generationId, position: schema.variants.position, editedFromId: schema.variants.editedFromId }).from(schema.variants).where(inArray(schema.variants.generationId, ids)) : [];
  const sels = ids.length
    ? await db.select({ generationId: schema.selections.generationId, variantId: schema.selections.variantId, at: schema.selections.at }).from(schema.selections).where(and(inArray(schema.selections.generationId, ids), eq(schema.selections.auto, false)))
    : [];
  const fbs = ids.length ? await db.select({ variantId: schema.feedback.variantId, verdict: schema.feedback.verdict }).from(schema.feedback).where(inArray(schema.feedback.generationId, ids)) : [];
  const retryCalls = ids.length
    ? await db
        .select({ targetId: schema.aiCalls.targetId, attempt: schema.aiCalls.attempt })
        .from(schema.aiCalls)
        .where(and(eq(schema.aiCalls.ownerId, ownerId), eq(schema.aiCalls.targetKind, "generation"), inArray(schema.aiCalls.targetId, ids), sql`${schema.aiCalls.attempt} ->> 'reason' = 'diversity'`))
    : [];

  const selections: AbSelection[] = [];
  const rag: AbArmStats = { candidates: 0, rejects: 0, diversityRetries: 0 };
  const base: AbArmStats = { candidates: 0, rejects: 0, diversityRetries: 0 };
  for (const g of gens) {
    const arms = ((g.rag as { arms?: number[] } | null)?.arms ?? []) as number[];
    const gv = vars.filter((v) => v.generationId === g.id);
    const count = new Set(gv.filter((v) => !v.editedFromId).map((v) => v.position)).size;
    if (!count) continue;
    const posOf = (variantId: string) => gv.find((v) => v.id === variantId)?.position ?? -1;
    for (let p = 0; p < count; p++) (arms.includes(p) ? rag : base).candidates++;
    for (const f of fbs.filter((x) => x.verdict === "reject")) {
      const p = posOf(f.variantId);
      if (p >= 0) (arms.includes(p) ? rag : base).rejects++;
    }
    for (const c of retryCalls.filter((x) => x.targetId === g.id)) {
      const p = Number((c.attempt as { variant_index?: number }).variant_index);
      if (Number.isInteger(p)) (arms.includes(p) ? rag : base).diversityRetries++;
    }
    const first = sels.filter((s) => s.generationId === g.id).sort((a, b) => a.at.getTime() - b.at.getTime())[0];
    if (first) selections.push({ count, arms, chosen: posOf(first.variantId) });
  }
  return { generations: gens.length, ...abReport(selections, rag, base), arms: { rag, base } };
}
