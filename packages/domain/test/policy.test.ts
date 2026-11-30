import { describe, expect, it } from "vitest";
import { checkCopy, checkImagePrompt, extractQuantities } from "../src/index.js";

const ko = (text: string, extra: Partial<Parameters<typeof checkCopy>[0]> = {}) =>
  checkCopy({ text, role: "body", locale: "ko-KR", sources: ["최대 10% 결제일 할인 (11/1~11/30)", "후면 200MP 광각 카메라", "1,000,000원 상당 혜택"], productNames: ["갤럭시 Z 폴드8"], ...extra });

describe("카피 정책(F-13)", () => {
  it("원문에 있는 수치·단위와 제품명 숫자는 허용, 천 단위 쉼표 정규화", () => {
    expect(ko("결제일에 최대 10% 할인, 11/1부터 11/30까지")).toEqual([]);
    expect(ko("폴드8로 담는 200MP")).toEqual([]);
    expect(ko("1000000원 상당")).toEqual([]);
  });
  it("원문과 다른 수치·단위, 원문에 없는 숫자는 거부", () => {
    expect(ko("최대 15% 할인")[0]).toContain("15%");
    expect(ko("10원 할인")[0]).toContain("10원");
    expect(ko("3일 동안만")[0]).toContain("원문과 다릅니다");
    expect(ko("7가지 혜택")[0]).toContain("숫자 '7'");
  });
  it("단정 표현은 원문에 없으면 거부, 있으면 허용", () => {
    expect(ko("최고의 화면")[0]).toContain("단정 표현 '최고'");
    expect(ko("2배 더 밝게")[0]).toContain("단정 표현");
    expect(ko("최고의 화면", { sources: ["업계 최고 수준 화면"] })).toEqual([]);
  });
  it("금지 문구는 어디에 있어도 거부", () => {
    expect(ko("마지막 기회를 잡으세요")[0]).toContain("금지 문구");
  });
  it("숫자와 단위 사이, 제품명 중간 줄바꿈 거부", () => {
    expect(ko("최대 10\n% 할인")).toContain("숫자와 단위 사이에서 줄을 바꿀 수 없습니다.");
    expect(ko("갤럭시 Z\n폴드8")).toContain("제품명 '갤럭시 Z 폴드8' 중간에서 줄을 바꿀 수 없습니다.");
    expect(ko("새로운\n갤럭시 Z 폴드8")).toEqual([]);
  });
  it("헤드라인 2줄, 메일 제목 1줄, 최대 길이", () => {
    expect(ko("가\n나\n다", { role: "headline" })).toContain("헤드라인은 최대 2줄입니다.");
    expect(ko("가\n나", { role: "subject" })).toContain("메일 제목은 한 줄이어야 합니다.");
    expect(ko("열 글자 넘는 긴 문장입니다", { maxLength: 5 })[0]).toContain("최대 5자");
  });
  it("영어 정책: 단어 경계와 대소문자 무시", () => {
    const en = (t: string) => checkCopy({ text: t, role: "body", locale: "en-US", sources: ["Up to 10% off"], productNames: ["Galaxy Z Fold8"] });
    expect(en("The BEST screen")[0]).toContain("best".toUpperCase());
    expect(en("Bestow joy, 10% off")).toEqual([]);
  });
  it("상표 block 모드: 원문의 ®·™ 표기 유지", () => {
    const r = ko("Gorilla 유리", { sources: ["Gorilla® 유리"], trademarkMode: "block" });
    expect(r[0]).toContain("®");
    expect(ko("Gorilla® 유리", { sources: ["Gorilla® 유리"], trademarkMode: "block" })).toEqual([]);
  });
  it("수치 추출", () => {
    expect(extractQuantities("1,200원과 5G, 8", "ko-KR")).toEqual([
      { num: "1200", unit: "원" },
      { num: "5", unit: "g" },
      { num: "8", unit: null },
    ]);
  });
});

describe("이미지 프롬프트 정책(F-13)", () => {
  const chk = (prompt: string) => checkImagePrompt({ prompt, sources: ["후면 200MP 카메라, 5세대 칩"], productNames: ["Galaxy Z Fold8"] });
  it("원문 규격(별칭 포함)은 허용, 다른 규격은 거부", () => {
    expect(chk("a phone with 200MP camera, 5th gen chip")).toEqual([]);
    expect(chk("phone with 108MP camera")[0]).toContain("108mp");
  });
  it("로고 요청은 거부, 같은 구절에서 부정하면 허용", () => {
    expect(chk("show the samsung logo on the back")[0]).toContain("logo");
    expect(chk("clean back, no logo or text")).toEqual([]);
    expect(chk("로고 없이 깔끔한 뒷면")).toEqual([]);
  });
  it("다른 회사 브랜드는 시각 표현과 함께 있을 때만 거부", () => {
    expect(chk("an iphone logo visible on the table")).toHaveLength(2);
    expect(chk("a desk, iPhone-free scene")).toEqual([]);
  });
});
