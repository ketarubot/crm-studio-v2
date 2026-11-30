import { describe, expect, it } from "vitest";
import { abReport, approvedDoc, cautionDoc, cosine, poissonBinomialUpperTail, ragArms, ragEmbeddingCalls, ragPromptSection, rankRagDocs } from "../src/index.js";

const seq = (...xs: number[]) => {
  let i = 0;
  return () => xs[i++ % xs.length]!;
};

describe("RAG 문서·검색(F-14)", () => {
  it("change·avoid가 없는 피드백, keep 판정은 주의 문서가 아님", () => {
    const base = { stage: "copy" as const, locale: "ko-KR", persona: "mz", projectId: "p", feedbackId: "f", payload: { subject: "s", slots: {} } };
    expect(cautionDoc({ ...base, verdict: "keep", change: "x", avoid: null })).toBeNull();
    expect(cautionDoc({ ...base, verdict: "reject", change: " ", avoid: null })).toBeNull();
    expect(cautionDoc({ ...base, verdict: "revise", change: "더 짧게", avoid: null })!.content).toContain("바꿀 점: 더 짧게");
    expect(approvedDoc({ stage: "order", locale: "ko-KR", persona: null, projectId: "p", selectionId: "s1", title: "1안", payload: { order: ["a", "b"] } }).content).toContain("순서: a > b");
  });

  it("코사인 + 같은 페르소나 0.05, approved 3·caution 2", () => {
    expect(cosine([1, 0], [1, 0])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    const docs = [
      { id: "a1", kind: "approved" as const, persona: "x", content: "a1", embedding: [1, 0] },
      { id: "a2", kind: "approved" as const, persona: "mz", content: "a2", embedding: [0.96, 0.28] },
      { id: "a3", kind: "approved" as const, persona: null, content: "a3", embedding: [0, 1] },
      { id: "a4", kind: "approved" as const, persona: null, content: "a4", embedding: [0.5, 0.5] },
      { id: "c1", kind: "caution" as const, persona: null, content: "c1", embedding: [1, 0] },
      { id: "c2", kind: "caution" as const, persona: null, content: "c2", embedding: [0, 1] },
      { id: "c3", kind: "caution" as const, persona: null, content: "c3", embedding: [0.7, 0.7] },
    ];
    const r = rankRagDocs([1, 0], docs, "mz");
    expect(r.filter((d) => d.kind === "approved").map((d) => d.id)).toEqual(["a2", "a1", "a4"]);
    expect(r.filter((d) => d.kind === "caution").map((d) => d.id)).toEqual(["c1", "c3"]);
    const section = ragPromptSection(r)!;
    expect(section).toContain("문장을 복사하지 마세요");
    expect(section).toContain("사실의 출처가 아닙니다");
    expect(section).toContain("지금 입력이 우선");
    expect(ragPromptSection([])).toBeNull();
  });

  it("배정: on은 전부, ab는 1~2안(후보 수보다 적게), off는 없음", () => {
    expect(ragArms("off", 3)).toEqual([]);
    expect(ragArms("on", 3)).toEqual([0, 1, 2]);
    expect(ragArms("ab", 3, seq(0.1, 0.9))).toHaveLength(1);
    expect(ragArms("ab", 3, seq(0.9, 0.1, 0.1))).toHaveLength(2);
    for (let i = 0; i < 50; i++) {
      const a = ragArms("ab", 2);
      expect(a.length).toBe(1);
    }
    expect(ragEmbeddingCalls(0)).toBe(1);
    expect(ragEmbeddingCalls(65)).toBe(3);
  });
});

describe("RAG A/B 리포트(F-44)", () => {
  it("포아송 이항 꼬리 확률", () => {
    expect(poissonBinomialUpperTail([0.5, 0.5], 2)).toBeCloseTo(0.25);
    expect(poissonBinomialUpperTail([0.5, 0.5], 0)).toBeCloseTo(1);
    expect(poissonBinomialUpperTail([1 / 3, 1 / 3, 1 / 3], 3)).toBeCloseTo(1 / 27);
  });

  const stats = { candidates: 90, rejects: 9, diversityRetries: 3 };
  it("30건 미만이면 보류", () => {
    const r = abReport([{ count: 3, arms: [0], chosen: 0 }], stats, stats);
    expect(r.decision).toBe("hold");
  });
  it("30건 이상·p<0.05·반려율·재시도 악화 없음이면 유지, 개선 없으면 폐기", () => {
    const strong = Array.from({ length: 30 }, (_, i) => ({ count: 3, arms: [0], chosen: i < 20 ? 0 : 1 }));
    const keep = abReport(strong, { candidates: 30, rejects: 2, diversityRetries: 1 }, { candidates: 60, rejects: 6, diversityRetries: 2 });
    expect(keep.pValue!).toBeLessThan(0.05);
    expect(keep.decision).toBe("keep");
    const flat = Array.from({ length: 30 }, (_, i) => ({ count: 3, arms: [0], chosen: i % 3 }));
    expect(abReport(flat, stats, stats).decision).toBe("discard");
    // 반려율이 5%p 이상 나빠지면 폐기
    expect(abReport(strong, { candidates: 30, rejects: 9, diversityRetries: 0 }, { candidates: 60, rejects: 6, diversityRetries: 0 }).decision).toBe("discard");
  });
});
