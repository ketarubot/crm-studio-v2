import { describe, expect, it } from "vitest";
import { checkTranslation } from "../src/index.js";

const opts = { sourceLocale: "ko-KR", targetLocale: "en-US", glossary: ["Galaxy Z Fold8"] };
const seg = (source: string, text: string, extra: object = {}) => ({ id: "s", slot_key: "k", role: "body", source, text, ...extra });

describe("번역 결정적 검사(R-15)", () => {
  it("수치 보존", () => {
    expect(checkTranslation(seg("최대 10% 할인 (11/1~11/30)", "Up to 10% off (11/1–11/30)"), opts)).toEqual([]);
    expect(checkTranslation(seg("최대 10% 할인", "Up to 15% off"), opts)[0]!.type).toBe("number");
  });
  it("®·™ 유지, 용어집 그대로, 고지 누락", () => {
    expect(checkTranslation(seg("Gorilla® 유리", "Gorilla glass"), opts)[0]!.type).toBe("trademark");
    expect(checkTranslation(seg("Galaxy Z Fold8 사전 구매", "Pre-order the Fold 8"), opts)[0]!.type).toBe("glossary");
    expect(checkTranslation(seg("조기 종료될 수 있습니다.", "", { role: "legal" }), opts)[0]!.type).toBe("legal_missing");
  });
  it("언어별 길이 예산(ko→en 2.6배)", () => {
    expect(checkTranslation(seg("짧게", "This is a much longer English sentence", { max_length: 2 }), opts)[0]!.type).toBe("length");
    expect(checkTranslation(seg("짧게", "Short", { max_length: 2 }), opts)).toEqual([]);
  });
});
