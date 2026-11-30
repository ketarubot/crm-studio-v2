import { describe, expect, it } from "vitest";
import { FeatureError, PodTemplateSchema, categoryDefaultFields, confirmProblems, featureGateProblems, featureValuesHash, flattenSlots, mergeAnalysis, validateFields, type FeatureField } from "../src/index.js";

const f = (id: string, label: string, value = "", status: FeatureField["status"] = "empty"): FeatureField => ({ id, label, value, status, source: "human" });

describe("특징 필드(R-04)", () => {
  it("카테고리 기본 필드: 폴더블은 힌지·커버 화면 포함, 모르는 카테고리는 기타", () => {
    expect(categoryDefaultFields("foldable_phone").map((x) => x.label)).toContain("힌지");
    expect(categoryDefaultFields("nope").map((x) => x.label)).toEqual(["전체 형태", "주요 부품", "색상·마감"]);
  });
  it("이름 중복, 값 없는 filled는 거부", () => {
    expect(() => validateFields([f("f_a", "힌지"), f("f_b", "힌지")])).toThrow(FeatureError);
    expect(() => validateFields([f("f_a", "힌지", "", "filled")])).toThrow("값을 입력");
  });
  it("확정 조건: 레퍼런스 키 일치, 채워진 필드 1개 이상", () => {
    expect(confirmProblems(null, "k")).toEqual(["확정할 특징 초안이 없습니다."]);
    expect(confirmProblems({ fields: [f("f_a", "a", "", "not_visible")], referencesKeyHash: "k" }, "k")[0]).toContain("채워진");
    expect(confirmProblems({ fields: [f("f_a", "a", "값", "filled")], referencesKeyHash: "old" }, "k")[0]).toContain("레퍼런스가 바뀌었습니다");
    expect(confirmProblems({ fields: [f("f_a", "a", "값", "filled")], referencesKeyHash: "k" }, "k")).toEqual([]);
  });
  it("값 해시는 uncertainties와 무관, 값·상태가 바뀌면 달라짐", () => {
    const a = [f("f_a", "힌지", "물방울", "filled")];
    expect(featureValuesHash(a)).toBe(featureValuesHash([{ ...a[0]!, source: "image" }]));
    expect(featureValuesHash(a)).not.toBe(featureValuesHash([{ ...a[0]!, value: "U자" }]));
  });
  it("분석 결과 합치기: 보이지 않으면 값 비움, 없는 필드를 만들면 거부, 바뀐 필드 기록", () => {
    const fields = [f("f_a", "힌지"), f("f_b", "카메라")];
    const r = mergeAnalysis(fields, { fields: [{ id: "f_a", value: "물방울형", status: "filled" }, { id: "f_b", value: "무언가", status: "not_visible" }], uncertainties: "측면 불명" });
    expect(r.fields.map((x) => [x.value, x.status, x.source])).toEqual([["물방울형", "filled", "image"], ["", "not_visible", "image"]]);
    expect(r.changed).toEqual(["f_a", "f_b"]);
    expect(() => mergeAnalysis(fields, { fields: [{ id: "f_zz", value: "x", status: "filled" }], uncertainties: "" })).toThrow("없는 필드");
  });
});

describe("이미지 생성 게이트(R-04 5번, F-10 2번)", () => {
  const pods = [
    PodTemplateSchema.parse({ id: "pod_a", label: "a", type: "hero", products: ["p1"], image_slots: [{ id: "img", aspect_ratio: "4:3", purpose: "product" }] }),
    PodTemplateSchema.parse({ id: "pod_b", label: "b", type: "text", products: ["p2"], copy_slots: [{ id: "h", role: "headline", source_text: "x" }] }),
  ];
  const slots = flattenSlots(pods, "ko-KR");
  const base = { refCount: 1, productRefCount: 1, refsKeyHash: "k", confirmed: { valuesHash: "v", referencesKeyHash: "k" }, draft: { valuesHash: "v" } };
  it("이미지 슬롯이 없는 POD의 제품은 검사하지 않음", () => {
    expect(featureGateProblems(pods, slots, [{ key: "p2", name: "B", ...base, productRefCount: 0, confirmed: null }])).toEqual([]);
  });
  it("형태 레퍼런스 없음 / 미확정 / 레퍼런스 변경 / 편집 중 값이 다름", () => {
    const p = (o: object) => featureGateProblems(pods, slots, [{ key: "p1", name: "A", ...base, ...o }]);
    expect(p({ productRefCount: 0 })[0]).toContain("형태 레퍼런스");
    expect(p({ confirmed: null })[0]).toContain("확정");
    expect(p({ refsKeyHash: "k2" })[0]).toContain("레퍼런스가 확정 이후 바뀌었습니다");
    expect(p({ draft: { valuesHash: "v2" } })[0]).toContain("편집 중인 특징");
    expect(p({})).toEqual([]);
  });
});
