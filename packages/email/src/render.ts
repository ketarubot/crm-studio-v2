/**
 * 이메일 HTML 생성(F-30, R-11, R-12). 600px 테이블 + 인라인 스타일, 스크립트 없음, 모든 텍스트 이스케이프.
 * 같은 입력이면 항상 같은 바이트를 냅니다(승인 해시 재비교, F-35).
 * 미리보기용(target=preview)은 편집 표시(data-*), lazy 로딩, 모바일 규칙을 .m375 범위 규칙으로 바꾼 CSS를 씁니다(A4).
 */

export type Layout = "text_top" | "image_top" | "image_left" | "image_right" | "cards_2" | "cards_3" | "overlay";

export interface EmailCopy {
  slot_key: string;
  role: string;
  text: string;
}

export interface EmailImage {
  slot_key: string;
  src: string;
  alt: string;
  width: number;
  height: number;
  width_pct?: number;
}

export interface Overlay {
  v: "top" | "middle" | "bottom";
  h: "left" | "center" | "right";
  scrim?: boolean;
  mobile_stack?: boolean;
  text_color?: "light" | "dark";
}

export interface FreeLayer {
  id: string;
  kind: "text" | "image";
  slot_key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  style?: { font_size?: number; color?: string; weight?: number; align?: "left" | "center" | "right"; line_height?: number };
}

export interface EmailPod {
  id: string;
  mode: "grid" | "free";
  layout: Layout;
  overlay?: Overlay | null;
  copy: EmailCopy[];
  images: EmailImage[];
  /** 반복 카드 */
  items?: { copy: EmailCopy[]; images: EmailImage[] }[];
  link?: string | null;
  /** 자유 배치 POD를 렌더링한 이미지(내보내기·미리보기) */
  free?: { src: string; width: number; height: number; alt: string } | null;
}

export interface EmailModel {
  lang: string;
  subject: string;
  pods: EmailPod[];
}

export interface RenderOptions {
  target: "export" | "preview";
}

export const FONT_STACK = "'Samsung One', 'SamsungOneKorean', 'Apple SD Gothic Neo', 'Malgun Gothic', 'Noto Sans KR', Arial, sans-serif";
const INK = "#1b1d22";
const ACCENT = "#1d3fbb";

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const escText = (s: string) => esc(s).replace(/\r?\n/g, "<br>");

/** 링크는 http(s)·mailto만 허용(그 밖은 버림) */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const u = url.trim();
  return /^(https?:\/\/|mailto:)/i.test(u) ? u : null;
}

const ROLE_STYLE: Record<string, string> = {
  eyebrow: `font-size:13px;line-height:1.5;color:#5b6170;font-weight:600;`,
  headline: `font-size:26px;line-height:1.3;font-weight:700;color:${INK};`,
  body: `font-size:16px;line-height:1.6;color:#33363d;`,
  price: `font-size:20px;line-height:1.4;font-weight:700;color:${INK};`,
  spec: `font-size:13px;line-height:1.5;color:#5b6170;`,
  legal: `font-size:11px;line-height:1.6;color:#7a7f8a;`,
};

/** 모바일 규칙(내보내기: @media, 미리보기: .m375 범위) */
const MOBILE_RULES: [string, string][] = [
  [".stack", "display:block !important;width:100% !important;max-width:100% !important;"],
  [".img-fluid", "width:100% !important;height:auto !important;"],
  [".m-only", "display:block !important;max-height:none !important;overflow:visible !important;"],
  [".d-only", "display:none !important;"],
  [".pad", "padding-left:16px !important;padding-right:16px !important;"],
  [".headline-m", "font-size:22px !important;"],
];

export function emailCss(target: RenderOptions["target"]): string {
  const base = `body{margin:0;padding:0;background:#f2f3f5;}table{border-collapse:collapse;}img{border:0;display:block;}a{color:${ACCENT};}`;
  if (target === "export") return `${base}@media only screen and (max-width:620px){${MOBILE_RULES.map(([s, r]) => `${s}{${r}}`).join("")}}`;
  return `${base}${MOBILE_RULES.map(([s, r]) => `.m375 ${s}{${r}}`).join("")}`;
}

function attrs(target: RenderOptions["target"], a: Record<string, string>): string {
  if (target !== "preview") return "";
  return Object.entries(a)
    .map(([k, v]) => ` data-${k}="${esc(v)}"`)
    .join("");
}

function img(im: EmailImage, width: number, o: RenderOptions, link?: string | null): string {
  const w = Math.round(width);
  const h = im.width && im.height ? Math.round((w * im.height) / im.width) : Math.round((w * 3) / 4);
  const lazy = o.target === "preview" ? ` loading="lazy"` : "";
  const tag = `<img class="img-fluid" src="${esc(im.src)}" width="${w}" height="${h}" alt="${esc(im.alt)}"${lazy}${attrs(o.target, { slot: im.slot_key })} style="display:block;width:${w}px;max-width:100%;height:auto;">`;
  const href = safeUrl(link);
  return href ? `<a href="${esc(href)}" target="_blank">${tag}</a>` : tag;
}

function copyBlock(copy: EmailCopy[], o: RenderOptions, link: string | null | undefined, color?: "light" | "dark"): string {
  const light = color === "light";
  return copy
    .filter((c) => c.text.trim())
    .map((c) => {
      const data = attrs(o.target, { slot: c.slot_key });
      if (c.role === "cta") {
        const href = safeUrl(link);
        const label = escText(c.text);
        const inner = href ? `<a href="${esc(href)}" target="_blank" style="display:inline-block;padding:12px 22px;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;">${label}</a>` : `<span style="display:inline-block;padding:12px 22px;color:#ffffff;font-weight:700;font-size:15px;">${label}</span>`;
        return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:16px 0 0;"${data}><tr><td bgcolor="${ACCENT}" style="border-radius:4px;">${inner}</td></tr></table>`;
      }
      let style = ROLE_STYLE[c.role] ?? ROLE_STYLE.body!;
      if (light) style = style.replace(/color:#[0-9a-f]{6};/gi, "") + "color:#ffffff;";
      const cls = c.role === "headline" ? ` class="headline-m"` : "";
      return `<p${cls}${data} style="margin:0 0 8px;font-family:${FONT_STACK};${style}">${escText(c.text)}</p>`;
    })
    .join("");
}

function cell(inner: string, cls = "pad"): string {
  return `<td class="${cls}" style="padding:24px 32px;font-family:${FONT_STACK};">${inner}</td>`;
}

function columns(a: string, b: string): string {
  return `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;"><tr><td class="stack" width="300" valign="middle" style="width:300px;">${a}</td><td class="stack" width="300" valign="middle" style="width:300px;">${b}</td></tr></table>`;
}

function overlayPod(pod: EmailPod, o: RenderOptions): string {
  const im = pod.images[0];
  const ov = pod.overlay ?? { v: "middle", h: "left" };
  if (!im) return `<tr><td>${cell(copyBlock(pod.copy, o, pod.link))}</td></tr>`;
  const h = im.width && im.height ? Math.round((600 * im.height) / im.width) : 450;
  const valign = ov.v;
  const align = ov.h;
  const light = (ov.text_color ?? "light") === "light";
  const scrim = ov.scrim ? `background-color:${light ? "rgba(0,0,0,0.45)" : "rgba(255,255,255,0.7)"};` : "";
  const text = copyBlock(pod.copy, o, pod.link, light ? "light" : "dark");
  const box = `<div class="${ov.mobile_stack ? "d-only" : ""}" style="display:inline-block;max-width:360px;text-align:${align};padding:20px 24px;${scrim}">${text}</div>`;
  const vml = `<!--[if gte mso 9]><v:rect xmlns:v="urn:schemas-microsoft-com:vml" fill="true" stroke="false" style="width:600px;height:${h}px;"><v:fill type="frame" src="${esc(im.src)}" color="#2a3140" /><v:textbox inset="0,0,0,0"><![endif]-->`;
  const vmlEnd = `<!--[if gte mso 9]></v:textbox></v:rect><![endif]-->`;
  const stack = ov.mobile_stack
    ? `<div class="m-only" style="display:none;max-height:0;overflow:hidden;mso-hide:all;"><div style="padding:20px 16px;">${copyBlock(pod.copy, o, pod.link)}</div></div>`
    : "";
  return `<tr><td class="img-fluid" background="${esc(im.src)}" bgcolor="#2a3140" width="600" height="${h}" valign="${valign}" align="${align}" style="background-image:url('${esc(im.src)}');background-size:cover;background-position:center;width:600px;height:${h}px;"${attrs(o.target, { slot: im.slot_key })}>${vml}<div style="padding:24px;text-align:${align};">${box}</div>${vmlEnd}</td></tr>${stack ? `<tr><td>${stack}</td></tr>` : ""}`;
}

function cardsPod(pod: EmailPod, o: RenderOptions, perRow: number): string {
  const items = pod.items?.length ? pod.items : [{ copy: pod.copy, images: pod.images }];
  const w = Math.floor(600 / perRow);
  const rows: string[] = [];
  for (let i = 0; i < items.length; i += perRow) {
    const cells = items
      .slice(i, i + perRow)
      .map((it) => {
        const pic = it.images[0] ? img(it.images[0], w - 24, o, pod.link) : "";
        return `<td class="stack" width="${w}" valign="top" style="width:${w}px;padding:12px;font-family:${FONT_STACK};">${pic}${pic ? '<div style="height:10px;line-height:10px;">&nbsp;</div>' : ""}${copyBlock(it.copy, o, pod.link)}</td>`;
      })
      .join("");
    rows.push(`<tr>${cells}</tr>`);
  }
  const head = pod.items?.length && pod.copy.length ? `<tr><td colspan="${perRow}" class="pad" style="padding:24px 32px 8px;">${copyBlock(pod.copy, o, pod.link)}</td></tr>` : "";
  return `<tr><td style="padding:12px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${head}${rows.join("")}</table></td></tr>`;
}

function gridPod(pod: EmailPod, o: RenderOptions): string {
  const image = pod.images[0];
  const imgW = (pct?: number, full = 600) => (full * Math.min(100, Math.max(30, pct ?? 100))) / 100;
  const pic = (full: number) => (image ? `<div style="text-align:center;">${img(image, imgW(image.width_pct, full), o, pod.link)}</div>` : "");
  const text = copyBlock(pod.copy, o, pod.link);
  const extraImages = pod.images.slice(1).map((im) => `<tr><td align="center">${img(im, imgW(im.width_pct), o, pod.link)}</td></tr>`).join("");
  switch (pod.layout) {
    case "overlay":
      return overlayPod(pod, o);
    case "cards_2":
      return cardsPod(pod, o, 2);
    case "cards_3":
      return cardsPod(pod, o, 3);
    case "image_left":
    case "image_right": {
      if (!image) return `<tr>${cell(text)}</tr>`;
      const a = pic(300);
      const b = `<div class="pad" style="padding:24px 28px;font-family:${FONT_STACK};">${text}</div>`;
      return `<tr><td>${pod.layout === "image_left" ? columns(a, b) : columns(b, a)}</td></tr>${extraImages}`;
    }
    case "text_top":
      return `${text ? `<tr>${cell(text)}</tr>` : ""}${image ? `<tr><td align="center">${pic(600)}</td></tr>` : ""}${extraImages}`;
    case "image_top":
    default:
      return `${image ? `<tr><td align="center">${pic(600)}</td></tr>` : ""}${extraImages}${text ? `<tr>${cell(text)}</tr>` : ""}`;
  }
}

function freePod(pod: EmailPod, o: RenderOptions): string {
  if (!pod.free) return `<tr><td class="pad" style="padding:24px 32px;font-family:${FONT_STACK};color:#7a7f8a;font-size:13px;">자유 배치 POD는 렌더링한 뒤 표시됩니다.</td></tr>`;
  const im: EmailImage = { slot_key: `${pod.id}/$free`, src: pod.free.src, alt: pod.free.alt, width: pod.free.width, height: pod.free.height };
  return `<tr><td align="center">${img(im, 600, o, pod.link)}</td></tr>`;
}

/** POD 하나의 행(<tr>…). 미리보기에서 POD별로 따로 그릴 때도 씁니다. */
export function renderPodRows(pod: EmailPod, o: RenderOptions): string {
  const inner = pod.mode === "free" ? freePod(pod, o) : gridPod(pod, o);
  return `<tr><td${attrs(o.target, { pod: pod.id })} style="padding:0;"><table role="presentation" width="600" cellpadding="0" cellspacing="0" class="stack" style="width:600px;background:#ffffff;">${inner}</table></td></tr>`;
}

/** POD 하나만 담은 600px 표(미리보기 POD 행용) */
export function renderPodTable(pod: EmailPod, o: RenderOptions): string {
  return `<table role="presentation" width="600" cellpadding="0" cellspacing="0" align="center" class="stack" style="width:600px;margin:0 auto;">${renderPodRows(pod, o)}</table>`;
}

/** 이메일 본문 표(전체) */
export function renderEmailBody(model: EmailModel, o: RenderOptions): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f2f3f5" style="background:#f2f3f5;"><tr><td align="center" style="padding:0;"><table role="presentation" width="600" cellpadding="0" cellspacing="0" class="stack" style="width:600px;max-width:600px;">${model.pods.map((p) => renderPodRows(p, o)).join("")}</table></td></tr></table>`;
}

/** 완성 HTML 문서. <html lang>은 로케일, <title>은 메일 제목 */
export function renderEmail(model: EmailModel, o: RenderOptions = { target: "export" }): string {
  return [
    "<!DOCTYPE html>",
    `<html lang="${esc(model.lang)}" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="x-apple-disable-message-reformatting">',
    `<title>${esc(model.subject)}</title>`,
    "<!--[if mso]><style>td,p,a{font-family:Arial,sans-serif !important;}</style><![endif]-->",
    `<style>${emailCss(o.target)}</style>`,
    "</head>",
    `<body style="margin:0;padding:0;background:#f2f3f5;">`,
    renderEmailBody(model, o),
    "</body>",
    "</html>",
  ].join("\n");
}

// ───────── 자유 배치(R-11b): 편집기와 내보내기 렌더러가 같은 마크업을 씁니다 ─────────

export interface FreePodInput {
  height: number;
  background: string;
  layers: FreeLayer[];
  texts: Record<string, string>;
  images: Record<string, { src: string }>;
}

/** 600px 폭 자유 배치 POD 마크업(절대 위치 레이어). 브라우저 미리보기와 헤드리스 렌더링이 같은 함수를 씁니다. */
export function renderFreePodMarkup(input: FreePodInput): string {
  const layers = [...input.layers]
    .sort((a, b) => a.z - b.z)
    .map((l) => {
      const box = `position:absolute;left:${l.x}px;top:${l.y}px;width:${l.w}px;height:${l.h}px;z-index:${l.z};`;
      if (l.kind === "image") {
        const src = input.images[l.slot_key]?.src ?? "";
        return `<img data-layer="${esc(l.id)}" src="${esc(src)}" alt="" style="${box}object-fit:cover;display:block;">`;
      }
      const s = l.style ?? {};
      return `<div data-layer="${esc(l.id)}" style="${box}font-family:${FONT_STACK};font-size:${s.font_size ?? 24}px;line-height:${s.line_height ?? 1.3};font-weight:${s.weight ?? 700};color:${esc(s.color ?? INK)};text-align:${s.align ?? "left"};overflow:hidden;word-break:keep-all;">${escText(input.texts[l.slot_key] ?? "")}</div>`;
    })
    .join("");
  return `<div class="free-pod" style="position:relative;width:600px;height:${input.height}px;overflow:hidden;background:${esc(input.background)};">${layers}</div>`;
}

export function freePodDocument(input: FreePodInput): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;}</style></head><body>${renderFreePodMarkup(input)}</body></html>`;
}
