import { describe, expect, it } from "vitest";
import { buildCheckItems, buildRenderPrompt, failReason, parseCheck } from "../src/index.js";

const fields = [
  { id: "f_hinge", label: "힌지", value: "물방울형", status: "filled" as const, source: "image" as const },
  { id: "f_back", label: "후면", value: "", status: "not_visible" as const, source: "image" as const },
];

describe("이미지 AI 검사 항목(F-26)", () => {
  it("확정 특징(채운 것만) + 폴더블 프리셋 5항목 + 오버레이 카피 영역", () => {
    const items = buildCheckItems({ purpose: "product", category: "foldable_phone", features: fields, overlay: { v: "top", h: "left" } });
    expect(items.map((i) => i.id)).toEqual(["feature:f_hinge", "device_state", "screen_gaze", "hand_contact", "camera_hinge", "camera_face", "copy_area"]);
  });
  it("그래픽 슬롯은 제품 외형 검사 없음, 다른 카테고리는 프리셋 없음", () => {
    expect(buildCheckItems({ purpose: "graphic", category: "foldable_phone", features: fields, overlay: null })).toEqual([]);
    expect(buildCheckItems({ purpose: "product", category: "earbuds", features: fields, overlay: null }).map((i) => i.id)).toEqual(["feature:f_hinge"]);
  });
  it("종합: fail 하나라도 → fail, 없으면 uncertain → pass. 빠진 항목은 uncertain", () => {
    const items = buildCheckItems({ purpose: "product", category: "earbuds", features: fields, overlay: { v: "top", h: "left" } });
    expect(parseCheck(items, { checks: [{ id: "feature:f_hinge", status: "pass", evidence: "일치" }, { id: "copy_area", status: "fail", evidence: "왼쪽 위에 손" }], summary: "" }).status).toBe("fail");
    const partial = parseCheck(items, { checks: [{ id: "feature:f_hinge", status: "pass", evidence: "일치" }], summary: "" });
    expect(partial.status).toBe("uncertain");
    expect(partial.checks.copy_area!.status).toBe("uncertain");
    expect(failReason(items, { copy_area: { status: "fail", evidence: "왼쪽 위에 손" } })).toBe("카피 영역: 왼쪽 위에 손");
  });
});

describe("렌더 프롬프트(F-24, R-08)", () => {
  it("후보 프롬프트 → 레퍼런스 지시 → 공통 지침 → 확정 특징 → 카피 영역 → 재생성 사유", () => {
    const p = buildRenderPrompt({
      prompt: "밝은 거실의 폴더블폰",
      aspectRatio: "4:3",
      refs: [{ role: "product", product: "폴드8" }, { role: "pod_style" }],
      features: [{ product: "폴드8", fields }],
      overlay: { v: "middle", h: "left" },
      reason: "힌지 모양 다름",
    });
    const order = ["밝은 거실", "참고 이미지", "공통 지침", "확정 외형 특징: 힌지: 물방울형", "카피 영역: middle-left", "재생성 사유: 힌지 모양 다름"].map((k) => p.indexOf(k));
    expect(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1]!))).toBe(true);
    expect(p).not.toContain("후면:");
    expect(p).toContain("제품·인물·로고·텍스트는 무시");
  });
});
