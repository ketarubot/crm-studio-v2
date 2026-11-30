import { describe, expect, it } from "vitest";
import { checkFreeLayers, checkTextOnImage, contrastRatio, imageHeavyWarning, relativeLuminance, withScrim } from "../src/index.js";

describe("가독성 계산 검사(R-13)", () => {
  it("WCAG 명암비: 흰 글자 vs 검정 21:1", () => {
    expect(contrastRatio(relativeLuminance([255, 255, 255]), relativeLuminance([0, 0, 0]))).toBeCloseTo(21, 0);
  });
  it("본문 4.5:1, 큰 글씨 3:1 기준과 배경 복잡도", () => {
    const mid = relativeLuminance([130, 130, 130]); // 흰 글자와 약 3.9:1
    expect(checkTextOnImage({ target: "t", bgLuminance: mid, edgeDensity: 0, textColor: "#ffffff", large: false })[0]!.type).toBe("contrast");
    expect(checkTextOnImage({ target: "t", bgLuminance: mid, edgeDensity: 0, textColor: "#ffffff", large: true })).toEqual([]);
    expect(checkTextOnImage({ target: "t", bgLuminance: 0, edgeDensity: 0.3, textColor: "#ffffff", large: false })[0]!.type).toBe("complexity");
    expect(withScrim(mid, true, 0.45)).toBeLessThan(mid);
  });
  it("자유 배치: 글자끼리 겹침, 이미지 핵심 영역 가림, 375px 실효 글씨 크기", () => {
    const w = checkFreeLayers([
      { id: "a", kind: "text", x: 0, y: 0, w: 100, h: 40, style: { font_size: 18 } },
      { id: "b", kind: "text", x: 50, y: 10, w: 100, h: 40, style: { font_size: 30 } },
      { id: "img", kind: "image", x: 0, y: 0, w: 600, h: 400 },
      { id: "c", kind: "text", x: 250, y: 180, w: 100, h: 40, style: { font_size: 30 } },
    ]);
    expect(w.map((x) => [x.type, x.target])).toEqual([
      ["overlap", "a"],
      ["overlap", "c"],
      ["font_size", "a"],
    ]);
    expect(w.find((x) => x.type === "font_size")!.message).toContain("375px");
  });
  it("자유 배치 POD가 절반 이상이면 이미지 위주 경고", () => {
    expect(imageHeavyWarning([{ mode: "free" }, { mode: "grid" }])?.type).toBe("image_heavy");
    expect(imageHeavyWarning([{ mode: "free" }, { mode: "grid" }, { mode: "grid" }])).toBeNull();
  });
});
