/**
 * 업로드 사진 정규화(F-19)와 품질 경고(F-20, AI 없음, 업로드를 막지 않음).
 */
import sharp from "sharp";
import { badRequest } from "./errors.js";

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_PIXELS = 20_000_000;
export const NORMALIZED_LONG_EDGE = 1600;

export type QualityWarning = "low_resolution" | "blurry" | "dark" | "extreme_aspect";

export const QUALITY_WARNING_TEXT: Record<QualityWarning, string> = {
  low_resolution: "해상도가 낮습니다(긴 변 800px 미만).",
  blurry: "흐릿해 보입니다.",
  dark: "너무 어둡습니다.",
  extreme_aspect: "가로세로 비율이 너무 깁니다(3:1 초과).",
};

export interface NormalizedImage {
  bytes: Buffer;
  width: number;
  height: number;
  warnings: QualityWarning[];
}

function sniff(buf: Buffer): "jpeg" | "png" | "webp" | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return null;
}

/** base64(데이터 URL 접두 허용)를 바이트로. 형식이 틀리면 400 */
export function decodeBase64Image(data: string): Buffer {
  const raw = data.replace(/^data:image\/[a-z+]+;base64,/i, "").replace(/\s+/g, "");
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw badRequest("이미지 데이터 형식이 올바르지 않습니다.");
  const buf = Buffer.from(raw, "base64");
  if (buf.length > MAX_UPLOAD_BYTES) throw badRequest("이미지는 장당 5MB 이하여야 합니다.");
  return buf;
}

/** 512px 그레이스케일 소벨 엣지 강도의 99퍼센타일과 평균 밝기 */
async function sharpnessAndBrightness(img: Buffer): Promise<{ edgeP99: number; mean: number }> {
  const { data, info } = await sharp(img).resize(512, 512, { fit: "inside" }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i]!;
  const mags: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = (dx: number, dy: number) => data[(y + dy) * w + (x + dx)]!;
      const gx = -p(-1, -1) - 2 * p(-1, 0) - p(-1, 1) + p(1, -1) + 2 * p(1, 0) + p(1, 1);
      const gy = -p(-1, -1) - 2 * p(0, -1) - p(1, -1) + p(-1, 1) + 2 * p(0, 1) + p(1, 1);
      mags.push(Math.sqrt(gx * gx + gy * gy) / 4);
    }
  }
  mags.sort((a, b) => a - b);
  const edgeP99 = mags.length ? mags[Math.min(mags.length - 1, Math.floor(mags.length * 0.99))]! : 0;
  return { edgeP99, mean: data.length ? sum / data.length : 0 };
}

/** 품질 경고(F-20). 흰 배경 제품 사진이 정상이므로 "너무 밝음" 규칙은 두지 않습니다. */
export async function qualityWarnings(img: Buffer, originalLongEdge: number, width: number, height: number): Promise<QualityWarning[]> {
  const out: QualityWarning[] = [];
  if (originalLongEdge < 800) out.push("low_resolution");
  const { edgeP99, mean } = await sharpnessAndBrightness(img);
  if (edgeP99 < 40) out.push("blurry");
  if (mean < 35) out.push("dark");
  if (Math.max(width, height) / Math.max(1, Math.min(width, height)) > 3) out.push("extreme_aspect");
  return out;
}

/**
 * 정규화: 형식·크기·픽셀 수 검증(압축 폭탄 거부) → EXIF 방향 보정 → 투명 영역 흰 배경 합성
 * → 긴 변 1600px 이하 JPEG(품질 90) → 품질 경고.
 */
export async function normalizeUpload(buf: Buffer): Promise<NormalizedImage> {
  if (buf.length > MAX_UPLOAD_BYTES) throw badRequest("이미지는 장당 5MB 이하여야 합니다.");
  if (!sniff(buf)) throw badRequest("JPG, PNG, WebP 이미지만 올릴 수 있습니다.");
  let meta: sharp.Metadata;
  try {
    // 헤더만 읽어 크기를 먼저 확인합니다(디코딩 없음). 실제 디코딩에는 픽셀 상한을 겁니다.
    meta = await sharp(buf, { limitInputPixels: false }).metadata();
  } catch {
    throw badRequest("이미지를 읽을 수 없습니다.");
  }
  if (!meta.width || !meta.height) throw badRequest("이미지를 읽을 수 없습니다.");
  if (meta.width * meta.height > MAX_PIXELS) throw badRequest("이미지 픽셀 수가 너무 많습니다(2천만 이하).");
  const rotated = (meta.orientation ?? 1) >= 5;
  const origW = rotated ? meta.height : meta.width;
  const origH = rotated ? meta.width : meta.height;
  let out: { data: Buffer; info: sharp.OutputInfo };
  try {
    out = await sharp(buf, { limitInputPixels: MAX_PIXELS, failOn: "error" })
      .rotate()
      .flatten({ background: "#ffffff" })
      .resize(NORMALIZED_LONG_EDGE, NORMALIZED_LONG_EDGE, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw badRequest("이미지를 처리할 수 없습니다. 손상되었거나 지원하지 않는 형식입니다.");
  }
  const warnings = await qualityWarnings(out.data, Math.max(origW, origH), out.info.width, out.info.height);
  return { bytes: out.data, width: out.info.width, height: out.info.height, warnings };
}
