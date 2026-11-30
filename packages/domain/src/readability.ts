/**
 * 겹침·가독성 계산 검사(R-13, AI 없음). 픽셀 통계(평균 밝기·엣지 밀도)는 앱이 이미지에서 계산해 넘깁니다.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ReadabilityWarning {
  type: "overlap" | "contrast" | "font_size" | "complexity" | "image_heavy";
  target: string;
  message: string;
  value?: number;
}

export const MIN_FONT_PX = 12;
export const CONTRAST_BODY = 4.5;
export const CONTRAST_LARGE = 3;
export const COMPLEXITY_LIMIT = 0.15;
export const MOBILE_SCALE = 375 / 600;

export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** 이미지 레이어의 핵심 영역: 가운데 60% */
export function coreArea(r: Rect): Rect {
  return { x: r.x + r.w * 0.2, y: r.y + r.h * 0.2, w: r.w * 0.6, h: r.h * 0.6 };
}

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG 상대 휘도(0~1) */
export function relativeLuminance(rgb: [number, number, number]): number {
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

/** 명암비(1~21) */
export function contrastRatio(l1: number, l2: number): number {
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1]!, 16) : 0x1b1d22;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 반투명 막(scrim)을 덮은 배경 휘도: 검정(밝은 글자)·흰색(어두운 글자) 쪽으로 alpha만큼 섞음 */
export function withScrim(bgLuminance: number, light: boolean, alpha: number): number {
  return light ? bgLuminance * (1 - alpha) : bgLuminance * (1 - alpha) + alpha;
}

/** 오버레이 위치(9곳) → 이미지 안의 글자 영역(비율) */
export function overlayRegion(v: "top" | "middle" | "bottom", h: "left" | "center" | "right"): Rect {
  const x = { left: 0, center: 0.2, right: 0.4 }[h];
  const y = { top: 0, middle: 0.3, bottom: 0.6 }[v];
  return { x, y, w: 0.6, h: 0.4 };
}

export interface TextOnImage {
  target: string;
  /** 글자 아래 영역의 평균 휘도(0~1)와 엣지 밀도(0~1) */
  bgLuminance: number;
  edgeDensity: number;
  textColor: string;
  large: boolean;
}

/** 명암비와 배경 복잡도 */
export function checkTextOnImage(t: TextOnImage): ReadabilityWarning[] {
  const out: ReadabilityWarning[] = [];
  const ratio = contrastRatio(relativeLuminance(hexToRgb(t.textColor)), t.bgLuminance);
  const need = t.large ? CONTRAST_LARGE : CONTRAST_BODY;
  if (ratio < need) out.push({ type: "contrast", target: t.target, message: `글자와 배경의 명암비가 ${ratio.toFixed(1)}:1로 기준 ${need}:1보다 낮습니다.`, value: Math.round(ratio * 10) / 10 });
  if (t.edgeDensity > COMPLEXITY_LIMIT) out.push({ type: "complexity", target: t.target, message: "글자 아래 배경이 복잡해 읽기 어렵습니다.", value: Math.round(t.edgeDensity * 100) / 100 });
  return out;
}

export interface FreeLayerLike extends Rect {
  id: string;
  kind: "text" | "image";
  style?: { font_size?: number } | undefined;
}

/** 자유 배치: 겹침(글자끼리, 글자와 이미지 핵심 영역)과 600·375px 실효 글씨 크기 */
export function checkFreeLayers(layers: FreeLayerLike[]): ReadabilityWarning[] {
  const out: ReadabilityWarning[] = [];
  const texts = layers.filter((l) => l.kind === "text");
  const images = layers.filter((l) => l.kind === "image");
  for (let i = 0; i < texts.length; i++)
    for (let j = i + 1; j < texts.length; j++)
      if (intersects(texts[i]!, texts[j]!)) out.push({ type: "overlap", target: texts[i]!.id, message: "글자 레이어끼리 겹칩니다." });
  for (const t of texts)
    for (const im of images) if (intersects(t, coreArea(im))) out.push({ type: "overlap", target: t.id, message: "글자가 이미지의 핵심 영역을 가립니다." });
  for (const t of texts) {
    const size = t.style?.font_size ?? 24;
    if (size < MIN_FONT_PX) out.push({ type: "font_size", target: t.id, message: `600px에서 글씨가 ${size}px로 너무 작습니다.`, value: size });
    else if (size * MOBILE_SCALE < MIN_FONT_PX)
      out.push({ type: "font_size", target: t.id, message: `375px에서 실효 글씨 크기가 ${(size * MOBILE_SCALE).toFixed(1)}px로 너무 작습니다.`, value: Math.round(size * MOBILE_SCALE * 10) / 10 });
  }
  return out;
}

/** 메일 전체에서 이미지 비중이 높으면 경고(자유 배치 POD 비율) */
export function imageHeavyWarning(pods: { mode: string }[]): ReadabilityWarning | null {
  const free = pods.filter((p) => p.mode === "free").length;
  return pods.length && free / pods.length >= 0.5 ? { type: "image_heavy", target: "$email", message: "이미지 위주 메일은 스팸 판정에 불리합니다." } : null;
}
