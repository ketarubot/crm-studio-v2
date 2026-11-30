import { describe, expect, it } from "vitest";
import { RUBRIC_PRESETS, criteriaFor, lowCriteriaFeedback, parseScore, rubricContentHash } from "../src/index.js";

const criteria = RUBRIC_PRESETS[0]!.criteria;

describe("채점(R-07)", () => {
  it("기준별 0~100점과 근거, 가중 평균 총점", () => {
    const cs = criteria.slice(0, 2).map((c, i) => ({ ...c, weight: i === 0 ? 3 : 1 }));
    const r = parseScore(cs, { criteria: [{ id: cs[0]!.id, score: 80, rationale: "간결" }, { id: cs[1]!.id, score: 40, rationale: "답답" }] });
    expect("total" in r && r.total).toBe(70);
  });
  it("빠지거나 범위를 벗어난 점수는 문제로", () => {
    const r = parseScore(criteria.slice(0, 2), { criteria: [{ id: criteria[0]!.id, score: 120, rationale: "" }] });
    expect("problems" in r && r.problems.length).toBe(2);
  });
  it("대상별 기준: 카피 후보는 copy, 이미지 후보는 image, 조립본은 전부", () => {
    expect(criteriaFor(criteria, "copy").every((c) => c.target === "copy")).toBe(true);
    expect(criteriaFor(criteria, "image").every((c) => c.target === "image")).toBe(true);
    expect(criteriaFor(criteria, "assembly")).toHaveLength(criteria.length);
  });
  it("낮은 기준을 피드백으로: 낮은 순서, 기준 미만만", () => {
    expect(lowCriteriaFeedback([{ name: "A", score: 30, rationale: "x" }, { name: "B", score: 90, rationale: "y" }, { name: "C", score: 50, rationale: "z" }])).toBe("A(30점): x\nC(50점): z");
  });
  it("기준 내용 해시는 내용이 같으면 같음", () => {
    expect(rubricContentHash({ scope: ["assembly", "candidates"], criteria })).toBe(rubricContentHash({ scope: ["candidates", "assembly"], criteria }));
  });
});
