/**
 * 로케일 정책(R-02). 정책이 없는 로케일은 저장할 때 거부합니다.
 * 첫 버전 기본값: ko-KR, en-US (남은 질문 Q4 답에 따라 늘립니다).
 */
export interface LocalePolicy {
  locale: string;
  /** 길이 계산 방식 */
  lengthMode: "non_whitespace_chars" | "chars";
  /** 줄바꿈 규칙: 한중일은 keep-all */
  wordBreak: "keep-all" | "normal";
}

export const LOCALE_POLICIES: Record<string, LocalePolicy> = {
  "ko-KR": { locale: "ko-KR", lengthMode: "non_whitespace_chars", wordBreak: "keep-all" },
  "en-US": { locale: "en-US", lengthMode: "chars", wordBreak: "normal" },
};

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
