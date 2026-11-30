/**
 * 결정적 정책 검사(F-13, AI 없음). 위반 메시지(한국어)는 그 후보의 수정 지시가 되고,
 * 사람이 고친 카피·프롬프트에도 똑같이 적용합니다(원칙 8).
 */
import { localePolicy, textLength, type LocalePolicy } from "./locale.js";

export type TrademarkMode = "off" | "prompt" | "block";

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isLatin = (s: string) => /^[A-Za-z#$]/.test(s);
const normNum = (n: string) => n.replace(/,/g, "");

interface Quantity {
  num: string;
  unit: string | null;
}

function unitPattern(policy: LocalePolicy): string {
  return [...policy.units]
    .filter((u) => u !== "$")
    .sort((a, b) => b.length - a.length)
    .map((u) => (isLatin(u) ? `${escapeRe(u)}(?![A-Za-z])` : escapeRe(u)))
    .join("|");
}

/** (숫자, 단위) 쌍을 뽑습니다. 단위 없는 숫자는 unit=null. 천 단위 쉼표는 정규화합니다. */
export function extractQuantities(text: string, locale: string): Quantity[] {
  const policy = localePolicy(locale);
  const out: Quantity[] = [];
  const re = new RegExp(`(\\$\\s?)?(${NUM})\\s?(${unitPattern(policy)})?`, "gi");
  for (const m of text.normalize("NFKC").matchAll(re)) {
    const unit = m[1] ? "$" : m[3] ? m[3].toLowerCase() : null;
    out.push({ num: normNum(m[2]!), unit });
  }
  return out;
}

export interface CopyCheckInput {
  text: string;
  role: string;
  locale: string;
  /** 이 카피의 기준 원문들(POD 원문. 메일 제목이면 전체 원문) */
  sources: string[];
  productNames: string[];
  maxLength?: number;
  trademarkMode?: TrademarkMode;
}

function assertiveRegex(pattern: string): RegExp {
  return /^[A-Za-z]/.test(pattern) ? new RegExp(`\\b(?:${pattern})\\b`, "i") : new RegExp(pattern, "i");
}

function brokenNames(text: string, names: string[]): string[] {
  if (!text.includes("\n")) return [];
  const asSpace = text.replace(/\n/g, " ");
  const deleted = text.replace(/\n/g, "");
  const count = (hay: string, needle: string) => hay.split(needle).length - 1;
  const out: string[] = [];
  for (const name of names) {
    if (!name.trim()) continue;
    let broken = count(deleted, name) > count(asSpace, name);
    let idx = asSpace.indexOf(name);
    while (!broken && idx >= 0) {
      if (text.slice(idx, idx + name.length).includes("\n")) broken = true;
      idx = asSpace.indexOf(name, idx + 1);
    }
    if (broken) out.push(name);
  }
  return out;
}

/** 카피 정책. 위반이 없으면 빈 배열 */
export function checkCopy(input: CopyCheckInput): string[] {
  const policy = localePolicy(input.locale);
  const text = input.text.normalize("NFKC");
  const source = input.sources.join("\n").normalize("NFKC");
  const names = input.productNames.map((n) => n.normalize("NFKC"));
  const v: string[] = [];

  for (const phrase of policy.forbidden) {
    if (text.toLowerCase().includes(phrase.toLowerCase())) v.push(`금지 문구 '${phrase}'는 쓸 수 없습니다.`);
  }
  for (const pattern of policy.assertive) {
    const re = assertiveRegex(pattern);
    const hit = re.exec(text);
    if (hit && !re.test(source)) v.push(`단정 표현 '${hit[0]}'은(는) 원문에 없어 쓸 수 없습니다.`);
  }

  const sourceQ = extractQuantities(source, input.locale);
  const nameNums = new Set(names.flatMap((n) => extractQuantities(n, input.locale).map((q) => q.num)));
  const sourcePairs = new Set(sourceQ.filter((q) => q.unit).map((q) => `${q.num}|${q.unit}`));
  const sourceNums = new Set(sourceQ.map((q) => q.num));
  for (const q of extractQuantities(text, input.locale)) {
    if (q.unit) {
      if (!sourcePairs.has(`${q.num}|${q.unit}`)) v.push(`수치 '${q.unit === "$" ? "$" + q.num : q.num + q.unit}'가 원문과 다릅니다. 원문의 수치와 단위를 그대로 쓰세요.`);
    } else if (!sourceNums.has(q.num) && !nameNums.has(q.num)) {
      v.push(`숫자 '${q.num}'는 원문이나 제품명에 없습니다.`);
    }
  }

  if (input.trademarkMode === "block") {
    for (const m of source.matchAll(/([\p{L}\p{N}][\p{L}\p{N} ]{0,30}?)\s?([®™])/gu)) {
      const term = m[1]!.trim().split(" ").pop()!;
      if (text.includes(term) && !new RegExp(`${escapeRe(term)}\\s?${m[2]}`).test(text)) v.push(`'${term}'에는 원문처럼 ${m[2]} 표기가 필요합니다.`);
    }
  }

  if (new RegExp(`(?:${NUM})\\s*\\n\\s*(?:${unitPattern(policy)})`, "i").test(text)) v.push("숫자와 단위 사이에서 줄을 바꿀 수 없습니다.");
  for (const name of brokenNames(text, names)) v.push(`제품명 '${name}' 중간에서 줄을 바꿀 수 없습니다.`);
  if (input.role === "headline" && text.split("\n").length > 2) v.push("헤드라인은 최대 2줄입니다.");
  if (input.role === "subject" && text.includes("\n")) v.push("메일 제목은 한 줄이어야 합니다.");
  if (input.maxLength !== undefined) {
    const len = textLength(text, input.locale);
    if (len > input.maxLength) v.push(`길이가 ${len}자로 최대 ${input.maxLength}자를 넘습니다.`);
  }
  return [...new Set(v)];
}

// ───────── 이미지 프롬프트 정책 ─────────

const SPEC_UNITS = ["mah", "mp", "gb", "tb", "hz", "gen", "inch", "hours", "x", "w", "g"];
const SOURCE_ALIASES: [RegExp, string][] = [
  [/세대/g, "gen"],
  [/인치/g, "inch"],
  [/시간/g, "hours"],
  [/배/g, "x"],
];
const LOGO_TERMS = ["logo", "watermark", "emblem", "branding", "brand mark", "trademark", "chip graphic", "로고", "워터마크", "엠블럼", "브랜딩", "상표", "칩 그래픽"];
const NEGATIONS = ["no ", "without", "avoid", "not ", "never", "don't", "do not", "exclude", "free of", "없이", "금지", "제외", "넣지", "빼고", "없는", "말 것"];
const OTHER_BRANDS = ["apple", "iphone", "ipad", "google", "pixel", "huawei", "xiaomi", "oneplus", "sony", "lg", "motorola", "nokia", "애플", "아이폰", "아이패드", "구글", "픽셀", "화웨이", "샤오미", "소니", "엘지"];
const VISUAL_TERMS = ["logo", "icon", "text", "visible", "sign", "label", "screen showing", "로고", "아이콘", "텍스트", "글자", "보이는", "표시"];

function specs(text: string): Set<string> {
  const out = new Set<string>();
  const t = text.normalize("NFKC").toLowerCase();
  for (const m of t.matchAll(new RegExp(`(\\d+(?:\\.\\d+)?)\\s?(${SPEC_UNITS.join("|")})(?![a-z])`, "g"))) out.add(`${m[1]}${m[2]}`);
  for (const m of t.matchAll(/(\d+)(?:st|nd|rd|th)\s?gen/g)) out.add(`${m[1]}gen`);
  return out;
}

const clauses = (text: string) => text.toLowerCase().split(/[.;:\n,]|\bbut\b/);

export interface PromptCheckInput {
  prompt: string;
  sources: string[];
  productNames: string[];
}

/** 이미지 프롬프트 정책 */
export function checkImagePrompt(input: PromptCheckInput): string[] {
  const v: string[] = [];
  let source = input.sources.join("\n");
  for (const [re, alias] of SOURCE_ALIASES) source = source.replace(re, alias);
  const allowed = new Set([...specs(source), ...input.productNames.flatMap((n) => [...specs(n)])]);
  for (const s of specs(input.prompt)) if (!allowed.has(s)) v.push(`규격 '${s}'는 원문·제품명과 다릅니다.`);

  const names = input.productNames.join(" ").toLowerCase();
  for (const clause of clauses(input.prompt)) {
    const negated = NEGATIONS.some((n) => clause.includes(n));
    const logo = LOGO_TERMS.find((t) => clause.includes(t));
    if (logo && !negated) v.push(`로고·워터마크·브랜딩('${logo}')을 요청할 수 없습니다.`);
    const brand = OTHER_BRANDS.find((b) => new RegExp(`(^|[^a-z가-힣])${escapeRe(b)}([^a-z가-힣]|$)`).test(clause));
    if (brand && !names.includes(brand) && !negated && VISUAL_TERMS.some((t) => clause.includes(t))) {
      v.push(`다른 회사 브랜드('${brand}')를 보이게 할 수 없습니다.`);
    }
  }
  return [...new Set(v)];
}

/** 생성 프롬프트에 미리 넣는 규칙 요약(같은 규칙을 생성 전에 알려 줌) */
export function copyPolicyRules(locale: string, trademarkMode: TrademarkMode = "prompt"): string[] {
  const p = localePolicy(locale);
  return [
    `금지 문구: ${p.forbidden.join(", ")}`,
    `단정 표현(원문에 있을 때만 사용): ${p.assertive.map((a) => a.replace(/\\[ds]\+?|\(\?:.*?\)\??|\\s\*|\\b/g, "")).join(", ")}`,
    "단위가 붙은 수치는 원문과 숫자·단위가 정확히 같아야 합니다. 단위 없는 숫자는 원문이나 제품명에 있는 것만 씁니다.",
    "숫자와 단위 사이, 제품명 중간에서 줄을 바꾸지 않습니다. 헤드라인은 최대 2줄, 메일 제목은 한 줄입니다.",
    ...(trademarkMode !== "off" ? ["원문에 ®·™가 붙은 이름은 그 표기를 유지합니다."] : []),
  ];
}

export const IMAGE_PROMPT_RULES = [
  "로고, 워터마크, 엠블럼, 브랜딩, 상표, 칩 그래픽을 요청하지 않습니다(넣지 말라는 지시는 괜찮음).",
  "다른 회사 브랜드를 보이게 하지 않습니다.",
  "MP·Hz·세대·인치 같은 규격 수치는 원문·제품명에 있는 값만 씁니다.",
  "읽을 수 있는 UI 글자나 로고를 그리지 않습니다.",
];
