/**
 * 로케일 정책(R-02). 정책이 없는 로케일은 저장할 때 거부합니다.
 * 첫 버전 로케일: ko-KR, en-US (Q4 확정).
 * 카피 정책(F-13)의 금지 문구·단정 표현·단위 목록도 여기 둡니다.
 */
export interface LocalePolicy {
  locale: string;
  /** 길이 계산 방식 */
  lengthMode: "non_whitespace_chars" | "chars";
  /** 줄바꿈 규칙: 한중일은 keep-all */
  wordBreak: "keep-all" | "normal";
  /** 어디에 있어도 거부하는 문구 */
  forbidden: string[];
  /** 해당 POD 원문에 없으면 거부하는 단정 표현(정규식 원문) */
  assertive: string[];
  /** 수치 뒤에 붙는 단위(긴 것부터 매칭) */
  units: string[];
  /** 숫자 표기: 천 단위 구분 기호 */
  thousandsSeparator: string;
}

const COMMON_UNITS = ["mAh", "MP", "GB", "TB", "Hz", "mm", "kg", "W", "g", "%", "G"];

export const LOCALE_POLICIES: Record<string, LocalePolicy> = {
  "ko-KR": {
    locale: "ko-KR",
    lengthMode: "non_whitespace_chars",
    wordBreak: "keep-all",
    forbidden: ["무료 증정 보장", "전액 환불 보장", "지금 안 사면", "마지막 기회", "품절 임박"],
    assertive: ["최고", "최초", "유일", "완벽", "보장", "100%", "1위", "압도적", "\\d+(?:\\.\\d+)?\\s*배"],
    units: ["만원", "원", "인치", "시간", "세대", "개월", "일", "배", "년", ...COMMON_UNITS],
    thousandsSeparator: ",",
  },
  "en-US": {
    locale: "en-US",
    lengthMode: "chars",
    wordBreak: "normal",
    forbidden: ["guaranteed refund", "last chance", "buy now or never", "almost sold out"],
    assertive: ["best", "first", "only", "perfect", "guarantee[ds]?", "100%", "#1", "number one", "unbeatable", "\\d+(?:\\.\\d+)?\\s*x\\b"],
    units: ["inches", "inch", "hours", "hour", "months", "days", "gen", "x", "$", ...COMMON_UNITS],
    thousandsSeparator: ",",
  },
};

export function localePolicy(locale: string): LocalePolicy {
  const p = LOCALE_POLICIES[locale];
  if (!p) throw new Error(`정책 파일이 없는 로케일입니다: ${locale}`);
  return p;
}

export function isSupportedLocale(locale: string): boolean {
  return Object.hasOwn(LOCALE_POLICIES, locale);
}

export function textLength(text: string, locale: string): number {
  const policy = LOCALE_POLICIES[locale];
  if (!policy) throw new Error(`정책 파일이 없는 로케일입니다: ${locale}`);
  const graphemes = [...new Intl.Segmenter(locale, { granularity: "grapheme" }).segment(text.normalize("NFC"))];
  if (policy.lengthMode === "non_whitespace_chars") return graphemes.filter((g) => !/^\s+$/u.test(g.segment)).length;
  return graphemes.length;
}
