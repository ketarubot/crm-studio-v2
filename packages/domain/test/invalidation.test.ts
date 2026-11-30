import { describe, expect, it } from "vitest";
import { ACK_REF, type InvalidationSnapshot, type Op, planInvalidation } from "../src/index.js";

/**
 * 모든 대상이 다 있는 상태. 제품 p1은 pod_hero에, p2는 pod_grid에 연결.
 * 이미지 선택은 v_img_a(이미지 i_a_hero, i_a_grid)를 가리킴.
 */
function full(): InvalidationSnapshot {
  return {
    generations: { order: "g_order", copy: "g_copy", image: "g_image" },
    selections: {
      order: { id: "s_order", variantId: "v_order_a" },
      copy: { id: "s_copy", variantId: "v_copy_a" },
      image: { id: "s_image", variantId: "v_img_a" },
    },
    images: [
      { id: "i_a_hero", variantId: "v_img_a", slotKey: "pod_hero/0/main", podId: "pod_hero" },
      { id: "i_a_grid", variantId: "v_img_a", slotKey: "pod_grid/0/main", podId: "pod_grid" },
      { id: "i_b_hero", variantId: "v_img_b", slotKey: "pod_hero/0/main", podId: "pod_hero" },
      { id: "i_b_grid", variantId: "v_img_b", slotKey: "pod_grid/0/main", podId: "pod_grid" },
    ],
    podProducts: { pod_hero: ["p1"], pod_grid: ["p2"], pod_text: [] },
    assembly: {
      id: "asm",
      imageSlots: [
        { slotKey: "pod_hero/0/main", imageId: "i_a_hero" },
        { slotKey: "pod_grid/0/main", imageId: "i_a_grid" },
      ],
    },
    translations: [
      { locale: "en-US", confirmationId: "tc_en" },
      { locale: "ja-JP", confirmationId: null },
    ],
    acknowledgements: [
      { id: "ack_img_hero", targetKind: "product_check", targetRef: ACK_REF.image("i_a_hero") },
      { id: "ack_img_grid", targetKind: "product_check", targetRef: ACK_REF.image("i_a_grid") },
      { id: "ack_read_hero", targetKind: "readability", targetRef: ACK_REF.readability("pod_hero", "ko-KR") },
      { id: "ack_read_text", targetKind: "readability", targetRef: ACK_REF.readability("pod_text", "ko-KR") },
    ],
    readability: [
      { id: "r_hero", podId: "pod_hero" },
      { id: "r_text", podId: "pod_text" },
    ],
    imageReviews: [
      { id: "rev_a_hero", imageId: "i_a_hero" },
      { id: "rev_a_grid", imageId: "i_a_grid" },
    ],
    pendingJobs: [
      { id: "job_img", stage: "image" },
      { id: "job_copy", stage: "copy" },
    ],
    finalApprovalId: "final",
  };
}

const kinds = (ops: Op[]) => ops.map((o) => o.op);
const archived = (ops: Op[]) => ops.filter((o) => o.op === "archiveGeneration").map((o) => (o as { stage: string }).stage);
const revoked = (ops: Op[]) => ops.filter((o) => o.op === "revokeSelection").map((o) => (o as { stage: string }).stage);
const find = <K extends Op["op"]>(ops: Op[], k: K) => ops.find((o) => o.op === k) as Extract<Op, { op: K }> | undefined;
const invalidatesFinal = (ops: Op[]) => ops.some((o) => o.op === "invalidateFinal");

/** 매트릭스에서 "유지되는 것"이 손대지 않았는지 공통 확인 */
function touchesNothingProductLevel(ops: Op[]) {
  expect(kinds(ops)).not.toContain("clearDraftFeatures");
}

describe("9장 무효화 매트릭스", () => {
  it("행 1: 브리프·POD 구조 저장 → 모든 단계 보관·선택 취소, 조립·번역·final 초기화, 특징·레퍼런스 유지", () => {
    const ops = planInvalidation({ kind: "brief_or_pods_saved" }, full());
    expect(archived(ops)).toEqual(["order", "copy", "image"]);
    expect(revoked(ops)).toEqual(["order", "copy", "image"]);
    expect(find(ops, "resetAssembly")?.assemblyId).toBe("asm");
    expect(find(ops, "archiveTranslations")?.locales).toEqual(["en-US", "ja-JP"]);
    expect(invalidatesFinal(ops)).toBe(true);
    touchesNothingProductLevel(ops);
    expect(kinds(ops)).not.toContain("markImagesStale");
  });

  it("행 2: 단계 재생성(copy) → copy·image 보관, order 선택 유지", () => {
    const ops = planInvalidation({ kind: "stage_regenerated", stage: "copy" }, full());
    expect(archived(ops)).toEqual(["copy", "image"]);
    expect(revoked(ops)).toEqual(["copy", "image"]);
    expect(kinds(ops)).toEqual(expect.arrayContaining(["resetAssembly", "archiveTranslations", "invalidateFinal"]));
  });

  it("행 3: 단계 선택(order) → 그 뒤 단계 보관, 현재 단계 후보는 유지(보관 안 함)", () => {
    const ops = planInvalidation({ kind: "stage_selected", stage: "order" }, full());
    expect(archived(ops)).toEqual(["copy", "image"]);
    expect(revoked(ops)).toEqual(["order", "copy", "image"]);
    expect(kinds(ops)).toEqual(expect.arrayContaining(["resetAssembly", "archiveTranslations", "invalidateFinal"]));
  });

  it("행 3: 마지막 단계(image) 선택 → 보관할 뒤 단계는 없지만 조립·번역·final은 초기화", () => {
    const ops = planInvalidation({ kind: "stage_selected", stage: "image" }, full());
    expect(archived(ops)).toEqual([]);
    expect(revoked(ops)).toEqual(["image"]);
    expect(kinds(ops)).toEqual(expect.arrayContaining(["resetAssembly", "archiveTranslations", "invalidateFinal"]));
  });

  it("행 4: 선택된 후보 편집(copy) → 해당 선택 취소, 그 뒤 단계 보관, 조립·번역·final 초기화", () => {
    const ops = planInvalidation({ kind: "candidate_edited", stage: "copy", variantId: "v_copy_a" }, full());
    expect(archived(ops)).toEqual(["image"]);
    expect(revoked(ops)).toEqual(["copy", "image"]);
    expect(archived(ops)).not.toContain("copy");
    expect(kinds(ops)).toEqual(expect.arrayContaining(["resetAssembly", "archiveTranslations", "invalidateFinal"]));
  });

  it("행 5: 선택 안 된 후보 편집 → 아무것도 바뀌지 않음", () => {
    expect(planInvalidation({ kind: "candidate_edited", stage: "copy", variantId: "v_copy_b" }, full())).toEqual([]);
  });

  it("행 6: 제품 p1 레퍼런스 변경 → p1 연결 이미지만 stale, 특징 초안·재생성 맥락·조립 이미지·final 초기화, order·copy·p2 유지", () => {
    const ops = planInvalidation({ kind: "product_references_changed", productId: "p1" }, full());
    expect(find(ops, "clearDraftFeatures")?.productId).toBe("p1");
    expect(find(ops, "markImagesStale")?.imageIds).toEqual(["i_a_hero", "i_b_hero"]);
    expect(revoked(ops)).toEqual(["image"]); // 선택 후보에 stale 이미지가 생김
    expect(find(ops, "clearRegenerationContext")?.stage).toBe("image");
    expect(find(ops, "clearAssemblyImageSlots")?.slotKeys).toEqual(["pod_hero/0/main"]);
    expect(find(ops, "revokeAcknowledgements")?.ids).toEqual(["ack_img_hero"]);
    expect(invalidatesFinal(ops)).toBe(true);
    expect(archived(ops)).toEqual([]);
    expect(kinds(ops)).not.toContain("resetAssembly");
  });

  it("행 6: 이미지 선택 후보와 무관한 제품이면 선택 유지", () => {
    const s = full();
    s.images = s.images.filter((i) => !(i.variantId === "v_img_a" && i.podId === "pod_hero"));
    const ops = planInvalidation({ kind: "product_references_changed", productId: "p1" }, s);
    expect(revoked(ops)).toEqual([]);
  });

  it("행 6: 어떤 POD에도 연결되지 않은 제품 → 이미지·조립은 유지, 초안·final만", () => {
    const ops = planInvalidation({ kind: "product_references_changed", productId: "p9" }, full());
    expect(kinds(ops)).not.toContain("markImagesStale");
    expect(kinds(ops)).not.toContain("clearAssemblyImageSlots");
    expect(find(ops, "clearDraftFeatures")?.productId).toBe("p9");
  });

  it("행 7: POD 연출 레퍼런스 변경 → image 보관·선택 취소, image 맥락·작업 초기화, 조립·final 초기화, 제품 특징 유지", () => {
    const ops = planInvalidation({ kind: "pod_style_references_changed", podId: "pod_hero" }, full());
    expect(archived(ops)).toEqual(["image"]);
    expect(revoked(ops)).toEqual(["image"]);
    expect(find(ops, "clearRegenerationContext")?.stage).toBe("image");
    expect(find(ops, "cancelJobs")?.jobIds).toEqual(["job_img"]);
    expect(kinds(ops)).toEqual(expect.arrayContaining(["resetAssembly", "invalidateFinal"]));
    touchesNothingProductLevel(ops);
  });

  it("행 8: 제품 p2 특징 확정(값 변경) → p2 연결 이미지만 stale, 맥락·final 초기화, 다른 제품 이미지 유지", () => {
    const ops = planInvalidation({ kind: "product_features_confirmed", productId: "p2", valuesChanged: true }, full());
    expect(find(ops, "markImagesStale")?.imageIds).toEqual(["i_a_grid", "i_b_grid"]);
    expect(find(ops, "clearAssemblyImageSlots")?.slotKeys).toEqual(["pod_grid/0/main"]);
    expect(find(ops, "clearRegenerationContext")).toBeDefined();
    expect(invalidatesFinal(ops)).toBe(true);
    touchesNothingProductLevel(ops);
    expect(archived(ops)).toEqual([]);
  });

  it("행 8: 값이 같으면(재확정) 아무것도 바뀌지 않음", () => {
    expect(planInvalidation({ kind: "product_features_confirmed", productId: "p2", valuesChanged: false }, full())).toEqual([]);
  });

  it("행 9: 이미지 프롬프트 편집 → 아무것도 바뀌지 않음", () => {
    expect(planInvalidation({ kind: "image_prompt_edited" }, full())).toEqual([]);
  });

  it("행 10: 이미지 재검사 → 그 이미지 검사 결과·확인 기록·final 초기화, 이미지 선택 유지", () => {
    const ops = planInvalidation({ kind: "image_rechecked", imageId: "i_a_hero" }, full());
    expect(find(ops, "supersedeImageReviews")?.ids).toEqual(["rev_a_hero"]);
    expect(find(ops, "revokeAcknowledgements")?.ids).toEqual(["ack_img_hero"]);
    expect(invalidatesFinal(ops)).toBe(true);
    expect(revoked(ops)).toEqual([]);
  });

  it("행 11: 이미지 재생성 → 이미지 선택·확인 기록·final 초기화", () => {
    const ops = planInvalidation({ kind: "image_regenerated", imageId: "i_a_grid" }, full());
    expect(revoked(ops)).toEqual(["image"]);
    expect(find(ops, "revokeAcknowledgements")?.ids).toEqual(["ack_img_grid"]);
    expect(invalidatesFinal(ops)).toBe(true);
    expect(archived(ops)).toEqual([]);
  });

  it("행 12: 조립 카피 수정 → 번역 확인·해당 POD 가독성·확인 기록·final 초기화, 단계 선택 유지", () => {
    const ops = planInvalidation({ kind: "assembly_edited", copySlotKeys: ["pod_hero/0/headline"], podIds: ["pod_hero"] }, full());
    expect(find(ops, "revokeTranslationConfirmations")?.confirmationIds).toEqual(["tc_en"]);
    expect(find(ops, "supersedeReadability")?.ids).toEqual(["r_hero"]);
    expect(find(ops, "revokeAcknowledgements")?.ids).toEqual(["ack_read_hero"]);
    expect(invalidatesFinal(ops)).toBe(true);
    expect(revoked(ops)).toEqual([]);
    expect(archived(ops)).toEqual([]);
    expect(kinds(ops)).not.toContain("resetAssembly");
  });

  it("행 12: 배치만 변경(카피 없음) → 번역 확인은 유지", () => {
    const ops = planInvalidation({ kind: "assembly_edited", copySlotKeys: [], podIds: ["pod_text"] }, full());
    expect(kinds(ops)).not.toContain("revokeTranslationConfirmations");
    expect(find(ops, "supersedeReadability")?.ids).toEqual(["r_text"]);
    expect(find(ops, "revokeAcknowledgements")?.ids).toEqual(["ack_read_text"]);
  });

  it("행 13: 번역 수정(en-US) → 그 언어 확인·final 초기화, 다른 언어 유지", () => {
    const ops = planInvalidation({ kind: "translation_edited", locale: "en-US" }, full());
    expect(ops).toEqual([
      { op: "revokeTranslationConfirmations", confirmationIds: ["tc_en"] },
      expect.objectContaining({ op: "invalidateFinal" }),
    ]);
  });

  it("행 14: 언어 설정 변경(ja-JP 제거) → 그 언어 번역 보관, final 초기화, 생성·조립 유지", () => {
    const ops = planInvalidation({ kind: "locales_changed", removed: ["ja-JP"] }, full());
    expect(find(ops, "archiveTranslations")?.locales).toEqual(["ja-JP"]);
    expect(invalidatesFinal(ops)).toBe(true);
    expect(kinds(ops)).not.toContain("resetAssembly");
    expect(archived(ops)).toEqual([]);
  });

  it("행 15: 채점 기준 변경 → 아무것도 바뀌지 않음(점수는 해시 비교로 '이전 버전')", () => {
    expect(planInvalidation({ kind: "rubric_changed" }, full())).toEqual([]);
  });

  it("행 16: 경고 확인 → 아무것도 바뀌지 않음", () => {
    expect(planInvalidation({ kind: "acknowledged" }, full())).toEqual([]);
  });

  it("final 취소에는 항상 사유가 붙음", () => {
    const ops = planInvalidation({ kind: "stage_regenerated", stage: "image" }, full());
    expect(find(ops, "invalidateFinal")?.reason).toBe("단계를 다시 생성했습니다.");
  });

  it("빈 상태에서는 어떤 변경도 Op를 만들지 않음(최종 승인 없음)", () => {
    const empty: InvalidationSnapshot = {
      generations: {}, selections: {}, images: [], podProducts: {}, assembly: null, translations: [],
      acknowledgements: [], readability: [], imageReviews: [], pendingJobs: [], finalApprovalId: null,
    };
    expect(planInvalidation({ kind: "brief_or_pods_saved" }, empty)).toEqual([]);
    expect(planInvalidation({ kind: "stage_selected", stage: "copy" }, empty)).toEqual([]);
  });
});

describe("추가 행(사용자 결정 2026-11-30)", () => {
  it("원문·베이스 언어 변경 → 구조 변경과 같음: 모든 단계 보관·선택 취소, 조립·번역·final 초기화", () => {
    const ops = planInvalidation({ kind: "base_locale_changed", removedTargets: [] }, full());
    expect(archived(ops)).toEqual(["order", "copy", "image"]);
    expect(revoked(ops)).toEqual(["order", "copy", "image"]);
    expect(kinds(ops)).toEqual(expect.arrayContaining(["resetAssembly", "archiveTranslations", "invalidateFinal"]));
    expect(find(ops, "invalidateFinal")?.reason).toBe("원문 또는 베이스 언어가 변경되었습니다.");
  });
});
