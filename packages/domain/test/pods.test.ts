import { describe, expect, it } from "vitest";
import {
  defaultMaxLength,
  PodTemplateSchema,
  candidateCount,
  flattenSlots,
  isOrderStageSkipped,
  possibleOrderCount,
  textLength,
  validateOrder,
  validatePodStructure,
} from "../src/index.js";

const pod = (id: string, extra: Record<string, unknown> = {}) =>
  PodTemplateSchema.parse({ id, label: id, type: "text", copy_slots: [{ id: "headline", role: "headline", source_text: "원문" }], ...extra });

describe("POD 구조", () => {
  it("슬롯이 없는 POD는 거부", () => {
    const empty = PodTemplateSchema.parse({ id: "pod_a", label: "a", type: "text" });
    expect(() => validatePodStructure([empty], [])).toThrow("슬롯이 하나도 없는 POD");
  });
  it("POD 0개는 거부", () => {
    expect(() => validatePodStructure([], [])).toThrow("1개 이상");
  });
  it("없는 제품 연결은 거부", () => {
    expect(() => validatePodStructure([pod("pod_a", { products: ["p9"] })], ["p1"])).toThrow("없는 제품");
  });
  it("반복 카드를 펼쳐 슬롯 주소를 붙임(A6)", () => {
    const p = pod("pod_cards", {
      copy_slots: [],
      repeat: {
        count: 3,
        item: { image_slots: [{ id: "img", aspect_ratio: "1:1", purpose: "product" }], copy_slots: [{ id: "title", role: "headline", source_text: "기본" }] },
        item_sources: [{ title: "첫째 카드" }],
      },
    });
    const slots = flattenSlots([p], "ko-KR");
    expect(slots.map((s) => s.slot_key)).toEqual([
      "pod_cards/0/img", "pod_cards/0/title", "pod_cards/1/img", "pod_cards/1/title", "pod_cards/2/img", "pod_cards/2/title",
    ]);
    expect(slots[1]!.source_text).toBe("첫째 카드");
    expect(slots[3]!.source_text).toBe("기본");
  });
  it("max_length 기본값은 원문 길이(로케일 정책, 한국어 공백 제외)의 1.3배·최소 +4자", () => {
    const slots = flattenSlots([pod("pod_a", { copy_slots: [{ id: "body", role: "body", source_text: "갤럭시 Z 폴드8" }] })], "ko-KR");
    expect(slots[0]!.max_length).toBe(11); // 7자 → max(ceil(9.1), 7+4) = 11
    expect(defaultMaxLength(40)).toBe(52);
    expect(defaultMaxLength(4)).toBe(8);
    const fixed = flattenSlots([pod("pod_a", { copy_slots: [{ id: "body", role: "body", source_text: "갤럭시 Z 폴드8", max_length: 5 }] })], "ko-KR");
    expect(fixed[0]!.max_length).toBe(5);
    expect(textLength("Galaxy Z", "en-US")).toBe(8);
  });
});

describe("순서 단계 후보 수(R-01)", () => {
  it("POD 1개면 건너뜀", () => {
    expect(isOrderStageSkipped([pod("pod_a")])).toBe(true);
  });
  it("POD 2개, 고정 없음 → 2안", () => {
    expect(candidateCount("order", [pod("pod_a"), pod("pod_b")])).toBe(2);
  });
  it("POD 2개 중 1개 고정 → 가능한 순서 1개 → 건너뜀(B3)", () => {
    const pods = [pod("pod_a", { locked_position: true }), pod("pod_b")];
    expect(possibleOrderCount(pods)).toBe(1);
    expect(isOrderStageSkipped(pods)).toBe(true);
  });
  it("POD 5개 → 3안, 다른 단계는 항상 3안", () => {
    const pods = ["a", "b", "c", "d", "e"].map((x) => pod(`pod_${x}`));
    expect(candidateCount("order", pods)).toBe(3);
    expect(candidateCount("copy", [pod("pod_a")])).toBe(3);
  });
  it("order 검증: 누락·중복·고정 위치 위반", () => {
    const pods = [pod("pod_a", { locked_position: true }), pod("pod_b"), pod("pod_c")];
    expect(validateOrder(["pod_a", "pod_c", "pod_b"], pods)).toBeNull();
    expect(validateOrder(["pod_a", "pod_b"], pods)).not.toBeNull();
    expect(validateOrder(["pod_a", "pod_b", "pod_b"], pods)).not.toBeNull();
    expect(validateOrder(["pod_b", "pod_a", "pod_c"], pods)).toContain("고정");
  });
});

import { EXAMPLE_PROJECT, estimateCalls } from "../src/index.js";

describe("예상 호출 수(R-01)", () => {
  it("이미지 호출 = 후보 수 × Σ 이미지 슬롯, 반복 카드 이미지도 셈", () => {
    const pods = [
      pod("pod_a", { image_slots: [{ id: "img", aspect_ratio: "4:3", purpose: "product" }] }),
      pod("pod_b", { copy_slots: [], repeat: { count: 4, item: { image_slots: [{ id: "img", aspect_ratio: "1:1", purpose: "scene" }], copy_slots: [{ id: "t", role: "headline", source_text: "x" }] } } }),
    ];
    const e = estimateCalls(pods, flattenSlots(pods, "ko-KR"));
    expect(e.imageSlots).toBe(5);
    expect(e.images).toBe(15);
    expect(e.stages[0]).toMatchObject({ stage: "order", candidates: 2, textCalls: { min: 2, max: 6 } });
    expect(e.warnings).toEqual([]);
  });
  it("POD가 많으면 경고만(막지 않음), POD 1개면 순서 단계 0회", () => {
    const many = Array.from({ length: 12 }, (_, i) => pod(`pod_${i}`, { image_slots: [{ id: "img", aspect_ratio: "4:3", purpose: "product" }] }));
    const e = estimateCalls(many, flattenSlots(many, "ko-KR"));
    expect(e.warnings).toHaveLength(2);
    const one = estimateCalls([pod("pod_a")], flattenSlots([pod("pod_a")], "ko-KR"));
    expect(one.stages[0]).toMatchObject({ skipped: true, candidates: 0 });
  });
});

describe("예제 프로젝트(R-05)", () => {
  it("POD 구조가 검증을 통과하고 고지 POD는 위치 고정", () => {
    const pods = EXAMPLE_PROJECT.pods.map((p) => PodTemplateSchema.parse(p));
    expect(() => validatePodStructure(pods, EXAMPLE_PROJECT.products.map((p) => p.key))).not.toThrow();
    expect(pods.find((p) => p.type === "legal")!.locked_position).toBe(true);
    expect(flattenSlots(pods, "ko-KR").filter((s) => s.pod_id === "pod_benefits")).toHaveLength(6);
  });
});
