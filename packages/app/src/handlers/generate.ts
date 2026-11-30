import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  MSG,
  STAGE_LABEL,
  type Stage,
  candidateCount,
  canonicalHash,
  evaluateStages,
  validateCandidate,
  type CandidateFeedback,
} from "@crm/domain";
import type { GeneratedVariant, GenerationReport } from "../ports.js";
import { JobSupersededError, assertJobCurrent, completeJob, setProgress, type JobRow } from "../queue.js";
import { loadProjectState, toEngineSnapshot, type ProjectState } from "../snapshot.js";
import { refreshListStatus } from "../projects.js";
import { autoScoreCandidates } from "../scoring.js";
import { prepareRag, type RagInfo } from "../rag.js";
import type { RagMode } from "@crm/domain";
import { type JobDeps, loadJobProject, lockJobProject, recordAiCalls } from "./common.js";

/** 현재 입력으로 계산한 그 단계의 지문(작업 시작·저장 시 비교용) */
function currentFingerprint(state: ProjectState, stage: Stage): string | null {
  return evaluateStages(toEngineSnapshot(state)).find((s) => s.stage === stage)?.fingerprint ?? null;
}

/** 생성기 결과를 저장 전에 다시 검증합니다(F-11 validate_variant, F-13 정책 포함). 문제가 없으면 null */
export function validateGeneratedVariant(stage: Stage, v: GeneratedVariant, state: ProjectState, locale: string): string | null {
  const problems = validateCandidate(
    { title: v.title?.trim() ?? "", reason: v.reason?.trim() ?? "", strategy: v.strategy, payload: v.payload ?? {} },
    { stage, locale, pods: state.pods, slots: state.slots, products: state.products.map((p) => ({ key: p.key, name: p.name, category: p.category })), brief: { persona: "", intensity: "medium", goal: "" }, selected: {} },
  );
  return problems[0] ?? null;
}

/** 재생성 맥락(F-10 5번, F-11): 자리별 이전 후보와 최신 리뷰, 전체 reject 패턴 */
async function loadFeedbackContext(db: JobDeps["db"], context: Record<string, unknown>) {
  const ids = (context.feedback_ids as string[] | undefined) ?? [];
  const feedback: Record<number, CandidateFeedback> = {};
  const rejectPatterns: string[] = [];
  if (!ids.length) return { feedback, rejectPatterns };
  const rows = await db
    .select({ f: schema.feedback, v: schema.variants })
    .from(schema.feedback)
    .innerJoin(schema.variants, eq(schema.variants.id, schema.feedback.variantId))
    .where(inArray(schema.feedback.id, ids));
  for (const { f, v } of rows) {
    feedback[v.position] = {
      previous: v.payload as Record<string, unknown>,
      verdict: f.verdict as CandidateFeedback["verdict"],
      ...(f.keep ? { keep: f.keep } : {}),
      ...(f.change ? { change: f.change } : {}),
      ...(f.avoid ? { avoid: f.avoid } : {}),
    };
    if (f.verdict === "reject") rejectPatterns.push(`${v.title}: ${f.avoid || f.change || "반려됨"}`);
  }
  return { feedback, rejectPatterns };
}

export class JobFailure extends Error {
  constructor(
    readonly kind: "rate_limited" | "failed",
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export async function runGenerateJob(deps: JobDeps, job: JobRow): Promise<void> {
  const { db } = deps;
  const stage = job.stage as Stage;
  const generationId = (job.payload as { generation_id: string }).generation_id;

  // 1) 잠금 밖에서 입력을 읽고 지문이 그대로인지 확인
  const project = await loadJobProject(db, job);
  const state = await loadProjectState(db, project);
  const gen = state.generations[stage];
  if (!gen || gen.id !== generationId || currentFingerprint(state, stage) !== job.inputFingerprint) {
    throw new JobFailure("failed", MSG.jobInputChanged, "input_changed");
  }

  const selected: Partial<Record<Stage, Record<string, unknown>>> = {};
  for (const [s, sel] of Object.entries(state.selections)) {
    const v = state.generations[s as Stage]?.variants.find((x) => x.id === sel!.variantId);
    if (v) selected[s as Stage] = v.payload as Record<string, unknown>;
  }
  const count = candidateCount(stage, state.pods);
  await setProgress(db, job, `${STAGE_LABEL[stage]} 후보 ${count}개를 만드는 중입니다.`, { done: 0, total: count });

  // 2) AI 호출(잠금 밖). 과금된 호출은 실패해도 모두 기록
  const ctx = gen.context as Record<string, unknown>;
  const { feedback, rejectPatterns } = await loadFeedbackContext(db, ctx);
  let variants: GeneratedVariant[];
  let report: GenerationReport | undefined;
  let callCount = 0;
  let ragInfo: RagInfo | null = null;
  try {
    // 과거 승인 검색(F-14): 켜 둔 경우에만, 이 작업 안에서 동기화·검색
    const rag = await prepareRag(
      db,
      deps.embedder,
      {
        mode: project.ragMode as RagMode,
        ownerId: job.ownerId,
        projectId: job.projectId,
        stage,
        locale: project.baseLocale,
        count,
        brief: project.brief as Record<string, unknown>,
        selected,
      },
      async (calls) => {
        await recordAiCalls(db, job, calls, { kind: "generation", id: generationId });
      },
    );
    ragInfo = rag?.info ?? null;
    const out = await deps.generator.generate({
      stage,
      candidateCount: count,
      baseLocale: project.baseLocale,
      brief: project.brief as Record<string, unknown>,
      pods: state.pods,
      slots: state.slots,
      selected,
      context: ctx,
      products: state.products.map((p) => ({ key: p.key, name: p.name, category: p.category })),
      feedback,
      rejectPatterns,
      reviewerFeedback: (ctx.generation_feedback as string | null | undefined) ?? null,
      rag: rag?.prompt ?? null,
    });
    await recordAiCalls(db, job, out.calls, { kind: "generation", id: generationId });
    variants = out.variants;
    report = out.report;
    callCount = out.calls.length;
  } catch (err) {
    const pe = err as { kind?: string; calls?: unknown[]; message?: string };
    if (Array.isArray(pe.calls)) await recordAiCalls(db, job, pe.calls as never, { kind: "generation", id: generationId });
    if (pe.kind === "rate_limited") throw new JobFailure("rate_limited", MSG.providerRateLimited, "rate_limited");
    if (pe.kind === "not_configured") throw new JobFailure("failed", MSG.providerNotConfigured, "not_configured");
    // 제공자 어댑터가 만든 메시지는 검증된 한국어 문장입니다(원본 오류 문자열 아님)
    if (pe.kind === "failed") throw new JobFailure("failed", pe.message ?? MSG.providerFailed, "provider_failed");
    if (pe.kind === "invalid") throw new JobFailure("failed", pe.message ?? MSG.variantInvalid, "variant_invalid");
    throw err;
  }

  if (variants.length !== count) throw new JobFailure("failed", `${MSG.variantInvalid} (후보 수가 ${count}개가 아닙니다)`, "variant_count");
  for (const v of variants) {
    const problem = validateGeneratedVariant(stage, v, state, project.baseLocale);
    if (problem) throw new JobFailure("failed", `${MSG.variantInvalid} ${problem}`.slice(0, 400), "variant_invalid");
  }

  // 3) 다시 잠그고, 그 사이 입력이 바뀌었으면 결과를 버림(4.4)
  await db.transaction(async (tx) => {
    await assertJobCurrent(tx, job);
    const locked = await lockJobProject(tx, job);
    const fresh = await loadProjectState(tx, locked);
    const freshGen = fresh.generations[stage];
    if (!freshGen || freshGen.id !== generationId || currentFingerprint(fresh, stage) !== job.inputFingerprint) {
      throw new JobSupersededError();
    }
    await tx.insert(schema.variants).values(
      variants.map((v, i) => ({
        projectId: job.projectId,
        generationId,
        position: i,
        title: v.title.trim(),
        strategy: v.strategy,
        reason: v.reason.trim(),
        payload: v.payload,
        payloadHash: canonicalHash(v.payload),
      })),
    );
    const finalStatus = stage === "image" && locked.imageMode === "generative" ? "designed" : "completed";
    await tx
      .update(schema.generations)
      .set({
        status: finalStatus,
        completedAt: new Date(),
        timing: sql`jsonb_build_object('duration_ms', (extract(epoch from now() - ${schema.generations.createdAt}) * 1000)::int, 'calls', ${callCount}::int, 'rounds', ${report?.rounds ?? 1}::int)`,
        diversity: report?.diversity ?? null,
        rag: ragInfo,
      })
      .where(and(eq(schema.generations.id, generationId), isNull(schema.generations.archivedAt)));
    await completeJob(tx, job, `${STAGE_LABEL[stage]} 후보를 만들었습니다.`);
    await refreshListStatus(tx, locked);
  });
  // 채점을 켰다면 후보마다 따로 자동 채점(이미지 연출은 이미지가 생긴 뒤 버튼으로)
  if (stage !== "image" && deps.scorer) {
    const fresh = await loadJobProject(db, job);
    const st = await loadProjectState(db, fresh);
    await autoScoreCandidates({ db, scorer: deps.scorer, blobs: deps.blobs }, fresh, st.generations[stage]?.variants.map((v) => v.id) ?? []);
  }
}
