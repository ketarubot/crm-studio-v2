import { describe, expect, it } from "vitest";
import { canonicalHash, canonicalJson } from "../src/index.js";

describe("정규화 해시", () => {
  it("키 순서와 무관하게 같은 해시", () => {
    expect(canonicalHash({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalHash({ a: { c: 3, d: 2 }, b: 1 }));
  });
  it("NFC 정규화: 조합형과 완성형 한글이 같은 해시", () => {
    const composed = "한";
    const decomposed = "한".normalize("NFD");
    expect(composed).not.toBe(decomposed);
    expect(canonicalHash({ t: composed })).toBe(canonicalHash({ t: decomposed }));
  });
  it("undefined 키는 빠짐, 배열 순서는 유지", () => {
    expect(canonicalJson({ a: undefined, b: [2, 1] })).toBe('{"b":[2,1]}');
  });
  it("유한하지 않은 숫자는 거부", () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
  });
});
