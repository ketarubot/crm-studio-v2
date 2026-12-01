import { describe, expect, it } from "vitest";
import { FIELD_HELP } from "../src/input-help.js";

// 항상 보이는 도움말(help)은 형식 규칙 한 줄. 설명이 길어지면 more(자세히)로 옮깁니다.
describe("입력 안내 길이", () => {
  it.each(Object.entries(FIELD_HELP))("%s: help는 40자 이하", (_key, h) => {
    expect(h.help.length).toBeLessThanOrEqual(40);
  });
  it.each(Object.entries(FIELD_HELP))("%s: help가 비면 more가 있어야 한다", (_key, h) => {
    if (!h.help) expect((h as { more?: string }).more?.length ?? 0).toBeGreaterThan(0);
  });
});
