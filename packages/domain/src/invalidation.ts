import { type Stage, stagesAfter, stagesFrom, GENERATION_STAGES } from "./stages.js";

/** 무효화를 일으키는 변경(00 문서 9장의 각 행) */
export type Change =
  | { kind: "brief_or_pods_saved" }
  | { kind: "stage_regenerated"; stage: Stage }
  | { kind: "stage_selected"; stage: Stage }
  | { kind: "candidate_edited"; stage: Stage; variantId: string }
  | { kind: "product_references_changed"; productId: string }
  | { kind: "pod_style_references_changed"; podId: string }
  | { kind: "product_features_confirmed"; productId: string; valuesChanged: boolean }
  | { kind: "image_prompt_edited" }
  | { kind: "image_rechecked"; imageId: string }
  | { kind: "image_regenerated"; imageId: string }
  | { kind: "assembly_edited"; copySlotKeys: string[]; podIds: string[] }
  | { kind: "translation_edited"; locale: string }
  | { kind: "locales_changed"; removed: string[] }
  /** 원문·베이스 언어 변경: 구조 변경처럼 모든 생성 단계를 무효화(사용자 결정 2026-11-30) */
  | { kind: "base_locale_changed"; removedTargets: string[] }
  | { kind: "rubric_changed" }
  | { kind: "acknowledged" };

/** 무효화 판단에 필요한 현재 상태 요약 */
export interface InvalidationSnapshot {
  /** 단계별 현재(보관되지 않은) 생성 id */
  generations: Partial<Record<Stage, string>>;
  /** 단계별 현재 선택 */
  selections: Partial<Record<Stage, { id: string; variantId: string }>>;
  /** 현재 이미지 생성의 현재 이미지들(후보 소유) */
  images: { id: string; variantId: string; slotKey: string; podId: string }[];
  /** pod_id → 연결된 제품 id */
  podProducts: Record<string, string[]>;
  /** 현재 조립 */
  assembly: { id: string; imageSlots: { slotKey: string; imageId: string | null }[] } | null;
  /** 현재(보관되지 않은) 번역 언어와 열린 확인 */
  translations: { locale: string; confirmationId: string | null }[];
  /** 열린 경고 확인 */
  acknowledgements: { id: string; targetKind: string; targetRef: string }[];
  /** 현재 가독성 결과 */
  readability: { id: string; podId: string }[];
  /** 현재 이미지 검사 결과(image_id 기준) */
  imageReviews: { id: string; imageId: string }[];
  /** 재개를 기다리거나 실패한 작업 */
  pendingJobs: { id: string; stage: Stage | null }[];
  /** 유효한 최종 승인 */
  finalApprovalId: string | null;
}

/** 무효화가 만드는 실행 단위. 저장소가 한 트랜잭션에서 순서대로 적용합니다. */
export type Op =
  | { op: "archiveGeneration"; stage: Stage; generationId: string }
  | { op: "revokeSelection"; stage: Stage; selectionId: string }
  | { op: "clearDraftFeatures"; productId: string }
  | { op: "markImagesStale"; imageIds: string[] }
  | { op: "clearRegenerationContext"; stage: Stage }
  | { op: "cancelJobs"; jobIds: string[] }
  | { op: "resetAssembly"; assemblyId: string }
  | { op: "clearAssemblyImageSlots"; assemblyId: string; slotKeys: string[] }
  | { op: "archiveTranslations"; locales: string[] }
  | { op: "revokeTranslationConfirmations"; confirmationIds: string[] }
  | { op: "supersedeReadability"; ids: string[] }
  | { op: "supersedeImageReviews"; ids: string[] }
  | { op: "revokeAcknowledgements"; ids: string[] }
  | { op: "invalidateFinal"; finalApprovalId: string; reason: string };

export const ACK_REF = {
  image: (imageId: string) => `image:${imageId}`,
  readability: (podId: string, locale: string) => `readability:${podId}:${locale}`,
  translation: (locale: string, segmentId: string) => `translation:${locale}:${segmentId}`,
  score: (scoreTarget: string) => `score:${scoreTarget}`,
};

const REASON: Record<Change["kind"], string> = {
  brief_or_pods_saved: "브리프 또는 POD 구조가 변경되었습니다.",
  stage_regenerated: "단계를 다시 생성했습니다.",
  stage_selected: "단계 선택이 바뀌었습니다.",
  candidate_edited: "선택된 후보를 편집했습니다.",
  product_references_changed: "제품 레퍼런스가 변경되었습니다.",
  pod_style_references_changed: "POD 연출 레퍼런스가 변경되었습니다.",
  product_features_confirmed: "제품 특징 확정본이 변경되었습니다.",
  image_prompt_edited: "이미지 프롬프트를 편집했습니다.",
  image_rechecked: "이미지를 다시 검사했습니다.",
  image_regenerated: "이미지를 다시 생성했습니다.",
  assembly_edited: "조립 내용이 변경되었습니다.",
  translation_edited: "번역이 수정되었습니다.",
  locales_changed: "언어 설정이 변경되었습니다.",
  base_locale_changed: "원문 또는 베이스 언어가 변경되었습니다.",
  rubric_changed: "채점 기준이 변경되었습니다.",
  acknowledged: "경고를 확인했습니다.",
};

export function invalidationReason(change: Change): string {
  return REASON[change.kind];
}

/**
 * 9장 무효화 매트릭스를 실행 계획으로 바꿉니다. 순수 함수이며 DB에 의존하지 않습니다.
 * 스냅샷에 대상이 없으면 그 Op는 만들지 않습니다.
 */
export function planInvalidation(change: Change, s: InvalidationSnapshot): Op[] {
  const ops: Op[] = [];
  const reason = invalidationReason(change);

  const archiveStages = (stages: Stage[]) => {
    for (const stage of stages) {
      const gen = s.generations[stage];
      if (gen) ops.push({ op: "archiveGeneration", stage, generationId: gen });
    }
  };
  const revokeStages = (stages: Stage[]) => {
    for (const stage of stages) {
      const sel = s.selections[stage];
      if (sel) ops.push({ op: "revokeSelection", stage, selectionId: sel.id });
    }
  };
  const resetAssembly = () => {
    if (s.assembly) ops.push({ op: "resetAssembly", assemblyId: s.assembly.id });
  };
  const archiveAllTranslations = () => {
    if (s.translations.length > 0) ops.push({ op: "archiveTranslations", locales: s.translations.map((t) => t.locale) });
  };
  const invalidateFinal = () => {
    if (s.finalApprovalId) ops.push({ op: "invalidateFinal", finalApprovalId: s.finalApprovalId, reason });
  };
  const revokeAcks = (pred: (a: { targetKind: string; targetRef: string }) => boolean) => {
    const ids = s.acknowledgements.filter(pred).map((a) => a.id);
    if (ids.length) ops.push({ op: "revokeAcknowledgements", ids });
  };
  /** 단계 무효화(보관 + 선택 취소) — 조립·번역·final 초기화 동반 */
  const invalidateStages = (stages: Stage[]) => {
    archiveStages(stages);
    revokeStages(stages);
    resetAssembly();
    archiveAllTranslations();
    invalidateFinal();
  };
  /** 제품 P가 연결된 이미지만 무효화(R-04, A1, A2) */
  const invalidateProductImages = (productId: string) => {
    const pods = new Set(Object.entries(s.podProducts).filter(([, ps]) => ps.includes(productId)).map(([pod]) => pod));
    const affected = s.images.filter((img) => pods.has(img.podId));
    if (affected.length) ops.push({ op: "markImagesStale", imageIds: affected.map((i) => i.id) });
    const sel = s.selections.image;
    if (sel && affected.some((img) => img.variantId === sel.variantId)) {
      ops.push({ op: "revokeSelection", stage: "image", selectionId: sel.id });
    }
    ops.push({ op: "clearRegenerationContext", stage: "image" });
    if (s.assembly) {
      const affectedIds = new Set(affected.map((i) => i.id));
      const slotKeys = s.assembly.imageSlots.filter((sl) => sl.imageId && affectedIds.has(sl.imageId)).map((sl) => sl.slotKey);
      if (slotKeys.length) ops.push({ op: "clearAssemblyImageSlots", assemblyId: s.assembly.id, slotKeys });
    }
    revokeAcks((a) => a.targetKind === "product_check" && affected.some((img) => a.targetRef === ACK_REF.image(img.id)));
    invalidateFinal();
  };

  switch (change.kind) {
    case "brief_or_pods_saved":
    case "base_locale_changed":
      invalidateStages([...GENERATION_STAGES]);
      break;
    case "stage_regenerated":
      invalidateStages(stagesFrom(change.stage));
      break;
    case "stage_selected": {
      // 같은 단계의 이전 선택은 새 선택으로 대체(취소)되고, 그 뒤 단계는 보관됩니다.
      revokeStages([change.stage]);
      invalidateStages(stagesAfter(change.stage));
      break;
    }
    case "candidate_edited": {
      const sel = s.selections[change.stage];
      if (sel && sel.variantId === change.variantId) {
        revokeStages([change.stage]);
        invalidateStages(stagesAfter(change.stage));
      }
      break;
    }
    case "product_references_changed":
      ops.push({ op: "clearDraftFeatures", productId: change.productId });
      invalidateProductImages(change.productId);
      break;
    case "product_features_confirmed":
      if (change.valuesChanged) invalidateProductImages(change.productId);
      break;
    case "pod_style_references_changed": {
      invalidateStages(["image"]);
      ops.push({ op: "clearRegenerationContext", stage: "image" });
      const jobs = s.pendingJobs.filter((j) => j.stage === "image").map((j) => j.id);
      if (jobs.length) ops.push({ op: "cancelJobs", jobIds: jobs });
      break;
    }
    case "image_prompt_edited":
    case "rubric_changed":
    case "acknowledged":
      break;
    case "image_rechecked": {
      const ids = s.imageReviews.filter((r) => r.imageId === change.imageId).map((r) => r.id);
      if (ids.length) ops.push({ op: "supersedeImageReviews", ids });
      revokeAcks((a) => a.targetRef === ACK_REF.image(change.imageId));
      invalidateFinal();
      break;
    }
    case "image_regenerated":
      revokeStages(["image"]);
      revokeAcks((a) => a.targetRef === ACK_REF.image(change.imageId));
      invalidateFinal();
      break;
    case "assembly_edited": {
      if (change.copySlotKeys.length > 0) {
        const ids = s.translations.map((t) => t.confirmationId).filter((id): id is string => !!id);
        if (ids.length) ops.push({ op: "revokeTranslationConfirmations", confirmationIds: ids });
      }
      const pods = new Set(change.podIds);
      const rIds = s.readability.filter((r) => pods.has(r.podId)).map((r) => r.id);
      if (rIds.length) ops.push({ op: "supersedeReadability", ids: rIds });
      revokeAcks((a) => a.targetKind === "readability" && [...pods].some((p) => a.targetRef.startsWith(`readability:${p}:`)));
      invalidateFinal();
      break;
    }
    case "translation_edited": {
      const t = s.translations.find((x) => x.locale === change.locale);
      if (t?.confirmationId) ops.push({ op: "revokeTranslationConfirmations", confirmationIds: [t.confirmationId] });
      invalidateFinal();
      break;
    }
    case "locales_changed": {
      const removed = s.translations.filter((t) => change.removed.includes(t.locale)).map((t) => t.locale);
      if (removed.length) ops.push({ op: "archiveTranslations", locales: removed });
      invalidateFinal();
      break;
    }
  }
  return ops;
}
