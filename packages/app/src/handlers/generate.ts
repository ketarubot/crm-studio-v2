import { and, eq, isNull, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  MSG,
  STAGE_LABEL,
  type Stage,
  candidateCount,
  canonicalHash,
  evaluateStages,
  validateOrder,
} from "@crm/domain";
import type { GeneratedVariant } from "../ports.js";
import { JobSupersededError, assertJobCurrent, completeJob, setProgress, type JobRow } from "../queue.js";
import { loadProjectState, toEngineSnapshot, type ProjectState } from "../snapshot.js";
import { refreshListStatus } from "../projects.js";
import { type JobDeps, loadJobProject, lockJobProject, recordAiCalls } from "./common.js";

/** 현재 입력으로 계산한 그 단계의 지문(작업 시작·저장 시 비교용) */
function currentFingerprint(state: ProjectState, stage: Stage): string | null {
  return evaluateStages(toEngineSnapshot(state)).find((s) => s.stage === stage)?.fingerprint ?? null;
}

/**
 * 후보 검증(F-11 validate_variant)의 단계 엔진 몫: 공통 필드와 구조.
 * 카피 정책(F-13)·다양성(F-12)·재시도 루프는 4단계에서 붙입니다.
 */
export function validateGeneratedVariant(stage: Stage, v: GeneratedVariant, state: ProjectState): string | null {
  if (!v.title?.trim()) return "제목이 비어 있습니다.";
  if (!v.reason?.trim()) return "제안 이유가 비어 있습니다.";
  if (v.reason.length > 100) return "제안 이유는 100자 이내여야 합니다.";
  const payload = v.payload ?? {};
  if (stage === "order") {
    const order = payload.order;
    if (!Array.isArray(order)) return "순서가 없습니다.";
    return validateOrder(order as string[], state.pods);
  }
  if (stage === "copy") {
    if (typeof payload.subject !== "string" || !payload.subject.trim()) return "메일 제목이 없습니다.";
    const slots = (payload.slots ?? {}) as Record<string, unknown>;
    for (const s of state.slots) {
      if (s.kind !== "copy" || s.role === "spec" || s.role === "legal" || !s.source_text) continue;
      const text = slots[s.slot_key];
      if (typeof text !== "string" || !text.trim()) return `카피 슬롯이 비어 있습니다: ${s.slot_key}`;
    }
    return null;
  }
  const slots = (payload.slots ?? {}) as Record<string, { prompt?: unknown; scene_spec?: unknown }>;
  for (const s of state.slots) {
    if (s.kind !== "image") continue;
    const spec = slots[s.slot_key];
    if (!spec || typeof spec.prompt !== "string" || !spec.prompt.trim() || !spec.scene_spec) return `이미지 슬롯에 프롬프트나 장면 지정이 없습니다: ${s.slot_key}`;
  }
  return null;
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
  let variants: GeneratedVariant[];
  try {
    const out = await deps.generator.generate({
      stage,
      candidateCount: count,
      baseLocale: project.baseLocale,
      brief: project.brief as Record<string, unknown>,
      pods: state.pods,
      slots: state.slots,
      selected,
      context: gen.context as Record<string, unknown>,
    });
    await recordAiCalls(db, job, out.calls, { kind: "generation", id: generationId });
    variants = out.variants;
  } catch (err) {
    const pe = err as { kind?: string; calls?: unknown[]; message?: string };
    if (Array.isArray(pe.calls)) await recordAiCalls(db, job, pe.calls as never, { kind: "generation", id: generationId });
    if (pe.kind === "rate_limited") throw new JobFailure("rate_limited", MSG.providerRateLimited, "rate_limited");
    if (pe.kind === "not_configured") throw new JobFailure("failed", MSG.providerNotConfigured, "not_configured");
    if (pe.kind === "failed") throw new JobFailure("failed", MSG.providerFailed, "provider_failed");
    throw err;
  }

  if (variants.length !== count) throw new JobFailure("failed", `${MSG.variantInvalid} (후보 수가 ${count}개가 아닙니다)`, "variant_count");
  for (const v of variants) {
    const problem = validateGeneratedVariant(stage, v, state);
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
        timing: sql`jsonb_build_object('duration_ms', (extract(epoch from now() - ${schema.generations.createdAt}) * 1000)::int)`,
      })
      .where(and(eq(schema.generations.id, generationId), isNull(schema.generations.archivedAt)));
    await completeJob(tx, job, `${STAGE_LABEL[stage]} 후보를 만들었습니다.`);
    await refreshListStatus(tx, locked);
  });
}
