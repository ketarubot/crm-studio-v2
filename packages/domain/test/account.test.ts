import { describe, expect, it } from "vitest";
import { looksLikeEmail, nicknameKey, validateNickname, validatePassword } from "../src/index.js";

describe("계정 규칙(F-01)", () => {
  it("NFKC 정규화 후 대소문자 무시 키", () => {
    expect(nicknameKey("ＡＢｃ")).toBe("abc");
    expect(nicknameKey("Kim_01")).toBe(nicknameKey("kim_01"));
  });
  it("닉네임 형식", () => {
    expect(validateNickname("검수자_1")).toBeNull();
    expect(validateNickname("a")).not.toBeNull();
    expect(validateNickname("공 백")).not.toBeNull();
    expect(validateNickname("x".repeat(21))).not.toBeNull();
  });
  it("비밀번호 8~128자", () => {
    expect(validatePassword("1234567")).not.toBeNull();
    expect(validatePassword("12345678")).toBeNull();
    expect(validatePassword("x".repeat(129))).not.toBeNull();
  });
  it("이메일 형식 아이디", () => {
    expect(looksLikeEmail("a@b.co")).toBe(true);
    expect(looksLikeEmail("nick")).toBe(false);
  });
});

describe("비밀번호 규칙 목록(화면 즉시 표시)", async () => {
  const { passwordChecks } = await import("../src/index.js");
  it.each([
    [7, { min: false, max: true }],
    [8, { min: true, max: true }],
    [128, { min: true, max: true }],
    [129, { min: true, max: false }],
  ])("%i자", (n, want) => {
    const got = Object.fromEntries(passwordChecks("a".repeat(n)).map((c) => [c.id, c.ok]));
    expect(got).toEqual(want);
    expect(validatePassword("a".repeat(n)) === null).toBe(want.min && want.max);
  });
});
