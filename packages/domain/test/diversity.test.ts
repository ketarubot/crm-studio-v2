import { describe, expect, it } from "vitest";
import { PodTemplateSchema, bigramJaccard, diversityReport, flattenSlots, hintOrder, orderSimilarity, searchOrders, sequenceRatio } from "../src/index.js";

const pod = (id: string, extra: Record<string, unknown> = {}) =>
  PodTemplateSchema.parse({ id, label: id, type: "text", copy_slots: [{ id: "headline", role: "headline", source_text: "원문" }], ...extra });

describe("유사도", () => {
  it("SequenceMatcher는 difflib과 같은 값", () => {
    expect(sequenceRatio("abcd", "bcde")).toBeCloseTo(0.75);
    expect(sequenceRatio("갤럭시 폴드", "갤럭시 폴드")).toBe(1);
    expect(sequenceRatio("", "")).toBe(1);
  });
  it("2-gram Jaccard는 공백 무시", () => {
    expect(bigramJaccard("큰 화면", "큰화면")).toBe(1);
    expect(bigramJaccard("가나다", "라마바")).toBe(0);
  });
  it("순서 유사도: 같은 순서 1, 역순 0", () => {
    expect(orderSimilarity(["a", "b", "c"], ["a", "b", "c"])).toBe(1);
    expect(orderSimilarity(["a", "b", "c"], ["c", "b", "a"])).toBe(0);
  });
});

describe("다양성 리포트", () => {
  it("copy 기준 0.65를 넘으면 실패, 쌍별 값 기록", () => {
    const pods = [pod("pod_a", { copy_slots: [{ id: "headline", role: "headline", source_text: "x" }, { id: "body", role: "body", source_text: "y" }] })];
    const slots = flattenSlots(pods, "ko-KR");
    const a = { "pod_a/0/headline": "펼치면 더 큰 화면", "pod_a/0/body": "결제일 할인" };
    const b = { "pod_a/0/headline": "펼치면 더 큰 화면", "pod_a/0/body": "결제일 할인 혜택" };
    const c = { "pod_a/0/headline": "출근길이 영화관으로", "pod_a/0/body": "카드로 내면 덜 냅니다" };
    const r = diversityReport("copy", [a, b, c], { slots, pods });
    expect(r.passed).toBe(false);
    expect(r.threshold).toBe(0.65);
    expect(r.pairs.find((p) => p.a === 0 && p.b === 1)!.similarity).toBeGreaterThan(0.65);
    expect(diversityReport("copy", [a, c], { slots, pods }).passed).toBe(true);
  });
  it("가능한 순서가 3보다 적으면 생략", () => {
    const r = diversityReport("order", [["pod_a", "pod_b"], ["pod_b", "pod_a"]], { slots: [], pods: [pod("pod_a"), pod("pod_b")] });
    expect(r).toMatchObject({ passed: true, constraint_limited: true });
  });
});

describe("순서 탐색(F-12)", () => {
  const pods = [
    pod("pod_hero", { type: "hero" }),
    pod("pod_spec", { role_tags: ["스펙"] }),
    pod("pod_benefit", { type: "benefit_cards", role_tags: ["혜택"] }),
    pod("pod_scene", { role_tags: ["사용 장면"] }),
    pod("pod_legal", { type: "legal", locked_position: true }),
  ];
  const hint = { front: { types: ["benefit_cards"], roleTags: ["혜택"] }, back: { types: ["legal"], roleTags: [] } };
  it("low는 원래 순서, high는 페르소나 힌트 순서에서 시작", () => {
    expect(searchOrders(pods, "low", hint, 3).orders[0]).toEqual(pods.map((p) => p.id));
    expect(searchOrders(pods, "high", hint, 3).orders[0]).toEqual(hintOrder(pods, hint));
    expect(hintOrder(pods, hint)[0]).toBe("pod_benefit");
  });
  it("세 안은 서로 다르고 고정 POD는 제자리, 기준 0.7 이내", () => {
    const { orders, relaxedThreshold } = searchOrders(pods, "medium", hint, 3);
    expect(new Set(orders.map((o) => o.join())).size).toBe(3);
    expect(orders.every((o) => o[4] === "pod_legal")).toBe(true);
    expect(relaxedThreshold).toBeUndefined();
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) expect(orderSimilarity(orders[i]!, orders[j]!)).toBeLessThanOrEqual(0.7);
  });
  it("POD가 많으면 표본 탐색으로도 3안을 만듦", () => {
    const many = Array.from({ length: 12 }, (_, i) => pod(`pod_${i}`));
    const { orders } = searchOrders(many, "medium", hint, 3);
    expect(orders).toHaveLength(3);
    expect(new Set(orders.map((o) => o.join())).size).toBe(3);
  });
  it("자유 POD가 3개면 거리를 충분히 못 벌려 기준을 완화", () => {
    const three = [pod("pod_a"), pod("pod_b"), pod("pod_c")];
    const r = searchOrders(three, "low", hint, 3);
    expect(r.orders).toHaveLength(3);
    const rep = diversityReport("order", r.orders, { slots: [], pods: three, ...(r.relaxedThreshold ? { relaxedThreshold: r.relaxedThreshold } : {}) });
    expect(rep.passed).toBe(true);
  });
});
