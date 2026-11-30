import { describe, expect, it } from "vitest";
import {
  type EngineSnapshot,
  StageRuleError,
  assertCanGenerate,
  assertCanSelect,
  evaluateStages,
  renderFingerprint,
  stageFingerprint,
} from "../src/index.js";

const baseFp = { briefHash: "b1", podContentHash: "p1", imageMode: "generative", sourceLocale: "ko-KR", baseLocale: "ko-KR", podStyleRefKeys: {} };

function snap(): EngineSnapshot {
  return { fingerprint: { ...baseFp }, orderSkipped: false, generations: {}, selections: {}, imageSlotKeys: [], images: [] };
}

/** order·copy가 선택된 상태를 만듭니다 */
function withSelected(stages: ("order" | "copy" | "image")[]): EngineSnapshot {
  const s = snap();
  const hashes: Record<string, string> = {};
  for (const stage of stages) {
    const fp = stageFingerprint(stage, { ...baseFp, selectionHashes: hashes })!;
    s.generations[stage] = { id: `g_${stage}`, status: "completed", dependsOn: fp, variants: [{ id: `v_${stage}`, payloadHash: `h_${stage}` }] };
    s.selections[stage] = { id: `s_${stage}`, generationId: `g_${stage}`, variantId: `v_${stage}`, dependsOn: fp, variantPayloadHash: `h_${stage}`, auto: false };
    hashes[stage] = `h_${stage}`;
  }
  return s;
}

describe("의존성 지문(4.2)", () => {
  it("앞 단계 선택이 없으면 지문을 만들 수 없음", () => {
    expect(stageFingerprint("copy", { ...baseFp, selectionHashes: {} })).toBeNull();
    expect(stageFingerprint("order", { ...baseFp, selectionHashes: {} })).not.toBeNull();
  });
  it("앞 단계 선택 내용이 바뀌면 지문이 바뀜", () => {
    const a = stageFingerprint("copy", { ...baseFp, selectionHashes: { order: "x" } });
    const b = stageFingerprint("copy", { ...baseFp, selectionHashes: { order: "y" } });
    expect(a).not.toBe(b);
  });
  it("POD 연출 레퍼런스는 image 단계 지문에만 들어감", () => {
    const sel = { order: "o", copy: "c" };
    const withRef = { ...baseFp, podStyleRefKeys: { pod_a: [["r1", "sha"]] as [string, string][] } };
    expect(stageFingerprint("copy", { ...baseFp, selectionHashes: sel })).toBe(stageFingerprint("copy", { ...withRef, selectionHashes: sel }));
    expect(stageFingerprint("image", { ...baseFp, selectionHashes: sel })).not.toBe(stageFingerprint("image", { ...withRef, selectionHashes: sel }));
  });
  it("렌더 지문: 제품 특징이 바뀌면 바뀌고, 제품 순서와는 무관(A1)", () => {
    const p = (id: string, f: string) => ({ productId: id, referencesKeyHash: "r", featuresValuesHash: f });
    const a = renderFingerprint({ slotSpecHash: "s", products: [p("p1", "f1"), p("p2", "f2")], podStyleRefKeys: [] });
    const b = renderFingerprint({ slotSpecHash: "s", products: [p("p2", "f2"), p("p1", "f1")], podStyleRefKeys: [] });
    const c = renderFingerprint({ slotSpecHash: "s", products: [p("p1", "f1x"), p("p2", "f2")], podStyleRefKeys: [] });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("단계 상태 판정", () => {
  it("처음에는 order만 생성 가능, 나머지는 잠김", () => {
    const st = evaluateStages(snap());
    expect(st.map((x) => x.status)).toEqual(["ready", "locked", "locked"]);
    expect(st[1]!.message).toBe("순서 단계에서 사람이 먼저 선택해야 합니다.");
  });
  it("order 선택 후 copy 생성 가능", () => {
    expect(evaluateStages(withSelected(["order"])).map((x) => x.status)).toEqual(["selected", "ready", "locked"]);
  });
  it("브리프가 바뀌면 선택이 만료되고 뒤 단계는 '선택이 만료' 메시지로 잠김", () => {
    const s = withSelected(["order", "copy"]);
    s.fingerprint.briefHash = "b2";
    const st = evaluateStages(s);
    expect(st[0]!.status).toBe("expired");
    expect(st[1]!.status).toBe("locked");
    expect(st[1]!.message).toBe("순서 단계의 선택이 만료되었습니다. 다시 선택하세요.");
  });
  it("선택된 후보 내용이 바뀌면(payload hash 불일치) 만료", () => {
    const s = withSelected(["order"]);
    s.generations.order!.variants[0]!.payloadHash = "changed";
    expect(evaluateStages(s)[0]!.status).toBe("expired");
  });
  it("순서 단계 건너뜀 + 자동 선택은 skipped", () => {
    const s = withSelected(["order"]);
    s.orderSkipped = true;
    s.selections.order!.auto = true;
    expect(evaluateStages(s)[0]!.status).toBe("skipped");
    expect(() => assertCanGenerate("order", s)).toThrow("건너뜁니다");
  });
  it("designed 상태 이미지는 선택 불가", () => {
    const s = withSelected(["order", "copy"]);
    const fp = assertCanGenerate("image", s);
    s.generations.image = { id: "g_image", status: "designed", dependsOn: fp, variants: [{ id: "v_image", payloadHash: "h" }] };
    expect(evaluateStages(s)[2]!.status).toBe("designed");
    expect(() => assertCanSelect({ stage: "image", variantId: "v_image", reviewerName: "검수", note: "이유" }, s)).toThrow("생성이 끝난 뒤");
  });
});

describe("후보 선택(F-18)", () => {
  const ready = () => {
    const s = withSelected(["order"]);
    const fp = assertCanGenerate("copy", s);
    s.generations.copy = { id: "g_copy", status: "completed", dependsOn: fp, variants: [{ id: "v1", payloadHash: "h1" }, { id: "v2", payloadHash: "h2" }] };
    return s;
  };
  it("검수자·이유 필수", () => {
    expect(() => assertCanSelect({ stage: "copy", variantId: "v1", reviewerName: " ", note: "x" }, ready())).toThrow("검수자");
    expect(() => assertCanSelect({ stage: "copy", variantId: "v1", reviewerName: "a", note: "" }, ready())).toThrow("선택 이유");
  });
  it("정상 선택은 현재 지문과 후보 해시를 돌려줌", () => {
    const s = ready();
    const r = assertCanSelect({ stage: "copy", variantId: "v2", reviewerName: "김검수", note: "간결함" }, s);
    expect(r).toEqual({ dependsOn: s.generations.copy!.dependsOn, variantPayloadHash: "h2", generationId: "g_copy" });
  });
  it("없는 후보는 404", () => {
    try {
      assertCanSelect({ stage: "copy", variantId: "nope", reviewerName: "a", note: "b" }, ready());
      expect.unreachable();
    } catch (e) {
      expect((e as StageRuleError).status).toBe(404);
    }
  });
  it("만료된 생성 결과는 선택 불가", () => {
    const s = ready();
    s.generations.copy!.dependsOn = "old";
    expect(() => assertCanSelect({ stage: "copy", variantId: "v1", reviewerName: "a", note: "b" }, s)).toThrow("만료");
  });
  it("앞 단계 선택이 없으면 선택 불가", () => {
    expect(() => assertCanSelect({ stage: "copy", variantId: "v1", reviewerName: "a", note: "b" }, snap())).toThrow("먼저 선택");
  });
  it("이미지 단계: 모든 슬롯 이미지가 있고 최신이어야 선택 가능", () => {
    const s = withSelected(["order", "copy"]);
    const fp = assertCanGenerate("image", s);
    s.generations.image = { id: "g_image", status: "completed", dependsOn: fp, variants: [{ id: "vi", payloadHash: "hi" }] };
    s.imageSlotKeys = ["pod_a/0/main", "pod_b/0/main"];
    s.images = [{ variantId: "vi", slotKey: "pod_a/0/main", done: true, fresh: true }];
    const input = { stage: "image" as const, variantId: "vi", reviewerName: "a", note: "b" };
    expect(() => assertCanSelect(input, s)).toThrow("이미지가 없는 슬롯");
    s.images.push({ variantId: "vi", slotKey: "pod_b/0/main", done: true, fresh: false });
    expect(() => assertCanSelect(input, s)).toThrow("다시 만들어야");
    s.images[1]!.fresh = true;
    expect(assertCanSelect(input, s).variantPayloadHash).toBe("hi");
  });
});

describe("언어와 지문", () => {
  it("베이스 언어가 바뀌면 모든 단계 지문이 바뀜", () => {
    const a = stageFingerprint("order", { ...baseFp, selectionHashes: {} });
    const b = stageFingerprint("order", { ...baseFp, baseLocale: "en-US", selectionHashes: {} });
    expect(a).not.toBe(b);
  });
});
