import { describe, expect, it } from "vitest";
import { EXTRACT_SCRIPT, FOCUS_SCRIPT, SCROLL_SCRIPT } from "../src/providers/playwright.js";

// 브라우저에 문자열로 넘기는 스크립트는 템플릿 문자열 안에서 역슬래시가 사라지기 쉬워(\s → s, \/ → /)
// 문법 오류나 다른 뜻의 정규식이 되어도 타입 검사로는 잡히지 않습니다. 여기서 해석해 봅니다.
describe("수집기 브라우저 스크립트", () => {
  it.each([
    ["FOCUS", FOCUS_SCRIPT],
    ["SCROLL", SCROLL_SCRIPT(40_000)],
    ["EXTRACT", EXTRACT_SCRIPT(40)],
  ])("%s 스크립트는 문법이 올바르다", (_name, src) => {
    expect(() => new Function(`return ${src.replace(/^\(/, "(")}`)).not.toThrow();
  });

  it("공백 정규식이 \\s로 남아 있다('s' 글자를 지우지 않음)", () => {
    for (const src of [FOCUS_SCRIPT, EXTRACT_SCRIPT(40)]) {
      expect(src).toContain("/\\s+/g");
      expect(src).not.toMatch(/replace\(\/s\+\/g/);
    }
  });
});
