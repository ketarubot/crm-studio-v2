import { candidateCount, isOrderStageSkipped, type FlatSlot, type PodTemplate } from "./pods.js";
import { MAX_CANDIDATES } from "./stages.js";

/** 생성 루프 최대 라운드(F-11) */
export const MAX_GENERATION_ROUNDS = 3;
export const MANY_PODS_WARNING = 10;
export const MANY_IMAGES_WARNING = 30;

export interface CallEstimate {
  stages: { stage: "order" | "copy" | "image"; skipped: boolean; candidates: number; textCalls: { min: number; max: number } }[];
  imageSlots: number;
  /** 후보 수 × Σ(POD별 이미지 슬롯 수) (R-01) */
  images: number;
  imageChecks: number;
  /** 자동 재생성(F-27)까지 포함한 최대 이미지 호출 */
  imagesMax: number;
  minutes: { min: number; max: number };
  warnings: string[];
}

/**
 * 생성 전에 보여 줄 예상 호출 수와 시간(R-01). 경고만 하고 막지 않습니다.
 * 시간은 호출당 대략값(텍스트 10~30초, 이미지 15~40초, 검사 5~15초)으로 계산한 범위입니다.
 */
export function estimateCalls(pods: PodTemplate[], slots: FlatSlot[]): CallEstimate {
  const orderSkipped = isOrderStageSkipped(pods);
  const stages = (["order", "copy", "image"] as const).map((stage) => {
    const skipped = stage === "order" && orderSkipped;
    const candidates = skipped ? 0 : candidateCount(stage, pods);
    return { stage, skipped, candidates, textCalls: { min: candidates, max: candidates * MAX_GENERATION_ROUNDS } };
  });
  const imageSlots = slots.filter((s) => s.kind === "image").length;
  const images = MAX_CANDIDATES * imageSlots;
  const textMin = stages.reduce((n, s) => n + s.textCalls.min, 0);
  const textMax = stages.reduce((n, s) => n + s.textCalls.max, 0);
  const minutes = {
    min: Math.max(1, Math.round((textMin * 10 + images * 15 + images * 5) / 60)),
    max: Math.max(1, Math.round((textMax * 30 + images * 2 * 40 + images * 2 * 15) / 60)),
  };
  const warnings: string[] = [];
  if (pods.length > MANY_PODS_WARNING) warnings.push(`POD가 ${pods.length}개입니다. 생성 시간과 비용이 늘어납니다.`);
  if (images > MANY_IMAGES_WARNING) warnings.push(`이미지 생성이 ${images}회, AI 검사가 ${images}회 필요합니다. 반복 카드의 이미지 슬롯을 줄일 수 있는지 확인하세요.`);
  return { stages, imageSlots, images, imageChecks: images, imagesMax: images * 2, minutes, warnings };
}
