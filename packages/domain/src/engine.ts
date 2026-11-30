import { MSG } from "./messages.js";
import { type StageFingerprintInput, stageFingerprint } from "./fingerprint.js";
import { GENERATION_STAGES, STAGE_LABEL, type Stage, stagesBefore } from "./stages.js";

/** 단계 엔진 판정에 필요한 현재 상태(서버가 DB에서 만들어 넘김) */
export interface EngineSnapshot {
  fingerprint: Omit<StageFingerprintInput, "selectionHashes">;
  orderSkipped: boolean;
  generations: Partial<
    Record<
      Stage,
      {
        id: string;
        status: "running" | "designed" | "completed" | "failed" | "waiting_retry";
        dependsOn: string;
        variants: { id: string; payloadHash: string }[];
      }
    >
  >;
  selections: Partial<
    Record<Stage, { id: string; generationId: string; variantId: string; dependsOn: string; variantPayloadHash: string; auto: boolean }>
  >;
  /** 이미지 단계 선택 검사용: 선택(또는 선택하려는) 후보의 슬롯별 이미지 상태 */
  imageSlotKeys: string[];
  images: { variantId: string; slotKey: string; done: boolean; fresh: boolean }[];
}

export type StageStatus =
  | "locked" // 앞 단계 선택 필요
  | "skipped" // 고를 것이 없음(자동 선택)
  | "ready" // 생성 가능, 결과 없음
  | "generating"
  | "designed" // 프롬프트 검수 대기(이미지)
  | "failed"
  | "waiting_retry"
  | "expired" // 결과나 선택이 현재 입력과 맞지 않음
  | "awaiting_selection"
  | "selected";

export interface StageState {
  stage: Stage;
  status: StageStatus;
  fingerprint: string | null;
  message?: string;
}

/** 유효한 선택만 남긴 해시 맵을 앞에서부터 쌓으며 각 단계 상태를 계산합니다. */
export function evaluateStages(s: EngineSnapshot): StageState[] {
  const validHashes: Partial<Record<Stage, string>> = {};
  const states: StageState[] = [];
  for (const stage of GENERATION_STAGES) {
    const fp = stageFingerprint(stage, { ...s.fingerprint, selectionHashes: validHashes });
    if (!fp) {
      const missing = stagesBefore(stage).find((p) => !validHashes[p])!;
      const sel = s.selections[missing];
      states.push({
        stage,
        status: "locked",
        fingerprint: null,
        message: sel ? MSG.selectionExpired(STAGE_LABEL[missing]) : MSG.previousSelectionMissing(STAGE_LABEL[missing]),
      });
      continue;
    }
    const gen = s.generations[stage];
    const sel = s.selections[stage];
    const selValid = !!sel && isSelectionValid(stage, sel, gen, fp, s);
    if (selValid) {
      validHashes[stage] = sel!.variantPayloadHash;
      states.push({ stage, status: stage === "order" && s.orderSkipped && sel!.auto ? "skipped" : "selected", fingerprint: fp });
      continue;
    }
    if (!gen) {
      states.push({ stage, status: "ready", fingerprint: fp });
      continue;
    }
    if (gen.dependsOn !== fp) {
      states.push({ stage, status: "expired", fingerprint: fp, message: MSG.generationExpired });
      continue;
    }
    const map = { running: "generating", designed: "designed", failed: "failed", waiting_retry: "waiting_retry", completed: "awaiting_selection" } as const;
    states.push({
      stage,
      status: sel ? "expired" : map[gen.status],
      fingerprint: fp,
      ...(sel ? { message: MSG.selectionExpired(STAGE_LABEL[stage]) } : {}),
    });
  }
  return states;
}

function isSelectionValid(
  stage: Stage,
  sel: NonNullable<EngineSnapshot["selections"][Stage]>,
  gen: EngineSnapshot["generations"][Stage],
  fp: string,
  s: EngineSnapshot,
): boolean {
  if (!gen || gen.id !== sel.generationId) return false;
  if (sel.dependsOn !== fp || gen.dependsOn !== fp) return false;
  const variant = gen.variants.find((v) => v.id === sel.variantId);
  if (!variant || variant.payloadHash !== sel.variantPayloadHash) return false;
  if (stage === "image" && imageProblem(sel.variantId, s) !== null) return false;
  return true;
}

function imageProblem(variantId: string, s: EngineSnapshot): string | null {
  for (const key of s.imageSlotKeys) {
    const img = s.images.find((i) => i.variantId === variantId && i.slotKey === key);
    if (!img || !img.done) return MSG.imagesMissing;
    if (!img.fresh) return MSG.imagesStale;
  }
  return null;
}

export class StageRuleError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** 생성 요청 가능 여부(F-10 1번). 가능하면 그 단계의 지문을 돌려줍니다. */
export function assertCanGenerate(stage: Stage, s: EngineSnapshot): string {
  if (stage === "order" && s.orderSkipped) throw new StageRuleError(MSG.orderStageSkipped);
  const state = evaluateStages(s).find((x) => x.stage === stage)!;
  if (state.status === "locked" || !state.fingerprint) throw new StageRuleError(state.message ?? MSG.stageNotGeneratable);
  return state.fingerprint;
}

export interface SelectInput {
  stage: Stage;
  variantId: string;
  reviewerName: string;
  note: string;
}

/** 후보 선택 규칙(F-18). 통과하면 선택에 기록할 지문과 후보 내용 해시를 돌려줍니다. */
export function assertCanSelect(input: SelectInput, s: EngineSnapshot): { dependsOn: string; variantPayloadHash: string; generationId: string } {
  const reviewer = input.reviewerName.trim();
  const note = input.note.trim();
  if (!reviewer) throw new StageRuleError(MSG.reviewerRequired);
  if (reviewer.length > 80) throw new StageRuleError(MSG.reviewerTooLong);
  if (!note) throw new StageRuleError(MSG.noteRequired);
  if (note.length > 1000) throw new StageRuleError(MSG.noteTooLong);
  if (input.stage === "order" && s.orderSkipped) throw new StageRuleError(MSG.orderStageSkipped);

  const state = evaluateStages(s).find((x) => x.stage === input.stage)!;
  if (state.status === "locked" || !state.fingerprint) throw new StageRuleError(state.message ?? MSG.stageNotGeneratable);
  const gen = s.generations[input.stage];
  if (!gen) throw new StageRuleError(MSG.generationMissing);
  if (gen.dependsOn !== state.fingerprint) throw new StageRuleError(MSG.generationExpired);
  if (gen.status !== "completed") throw new StageRuleError(MSG.generationNotReady);
  const variant = gen.variants.find((v) => v.id === input.variantId);
  if (!variant) throw new StageRuleError(MSG.variantNotFound, 404);
  if (input.stage === "image") {
    const problem = imageProblem(variant.id, s);
    if (problem) throw new StageRuleError(problem);
  }
  return { dependsOn: state.fingerprint, variantPayloadHash: variant.payloadHash, generationId: gen.id };
}
