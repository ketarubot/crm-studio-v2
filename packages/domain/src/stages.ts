/** 생성 단계 정의. 단계 순서와 의존 관계는 이 표 한 곳에서만 관리합니다. */
export const GENERATION_STAGES = ["order", "copy", "image"] as const;
export type Stage = (typeof GENERATION_STAGES)[number];

export const STAGE_LABEL: Record<Stage, string> = {
  order: "순서",
  copy: "카피",
  image: "이미지 연출",
};

export function isStage(value: unknown): value is Stage {
  return typeof value === "string" && (GENERATION_STAGES as readonly string[]).includes(value);
}

export function stageIndex(stage: Stage): number {
  return GENERATION_STAGES.indexOf(stage);
}

/** stage보다 앞선 단계들(가까운 순서가 아니라 정의 순서) */
export function stagesBefore(stage: Stage): Stage[] {
  return GENERATION_STAGES.slice(0, stageIndex(stage));
}

/** stage를 포함해 끝까지 */
export function stagesFrom(stage: Stage): Stage[] {
  return GENERATION_STAGES.slice(stageIndex(stage));
}

/** stage 다음부터 끝까지 */
export function stagesAfter(stage: Stage): Stage[] {
  return GENERATION_STAGES.slice(stageIndex(stage) + 1);
}

export const MAX_CANDIDATES = 3;
