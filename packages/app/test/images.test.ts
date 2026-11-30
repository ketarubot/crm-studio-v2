import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { decodeBase64Image, normalizeUpload } from "../src/index.js";
import { samplePhoto } from "./fixtures.js";

const fail = async (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

describe("업로드 정규화(F-19)", () => {
  it("긴 변 1600px 이하 JPEG, 투명 영역은 흰 배경", async () => {
    const png = await sharp({ create: { width: 3200, height: 1600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const out = await normalizeUpload(png);
    expect([out.width, out.height]).toEqual([1600, 800]);
    const meta = await sharp(out.bytes).metadata();
    expect(meta.format).toBe("jpeg");
    const { data } = await sharp(out.bytes).raw().toBuffer({ resolveWithObject: true });
    expect(data[0]).toBeGreaterThan(245); // 투명 → 흰색
  });
  it("EXIF 방향을 보정", async () => {
    const jpg = await sharp({ create: { width: 900, height: 300, channels: 3, background: "#888" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const out = await normalizeUpload(jpg);
    expect([out.width, out.height]).toEqual([300, 900]);
  });
  it("지원하지 않는 형식·5MB 초과·픽셀 폭탄은 거부", async () => {
    expect(await fail(normalizeUpload(Buffer.from("GIF89a....")))).toBe("JPG, PNG, WebP 이미지만 올릴 수 있습니다.");
    expect(() => decodeBase64Image(Buffer.alloc(5 * 1024 * 1024 + 10).toString("base64"))).toThrow("5MB");
    const bomb = await sharp({ create: { width: 6000, height: 4000, channels: 3, background: "#fff" } }).png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(5 * 1024 * 1024);
    expect(await fail(normalizeUpload(bomb))).toContain("픽셀");
  });
});

describe("품질 경고(F-20, AI 없음, 업로드는 막지 않음)", () => {
  it("선명하고 밝은 사진은 경고 없음", async () => {
    expect((await normalizeUpload(Buffer.from(await samplePhoto(1), "base64"))).warnings).toEqual([]);
  });
  it("해상도·어두움·흐림·비율", async () => {
    const small = await normalizeUpload(Buffer.from(await samplePhoto(1, { width: 600, height: 500 }), "base64"));
    expect(small.warnings).toContain("low_resolution");
    const dark = await normalizeUpload(await sharp({ create: { width: 1000, height: 1000, channels: 3, background: { r: 15, g: 15, b: 15 } } }).png().toBuffer());
    expect(dark.warnings).toEqual(expect.arrayContaining(["dark", "blurry"]));
    const wide = await normalizeUpload(Buffer.from(await samplePhoto(1, { width: 1600, height: 400 }), "base64"));
    expect(wide.warnings).toContain("extreme_aspect");
  });
  it("흰 배경 사진은 '너무 밝음' 경고가 없음", async () => {
    const white = await sharp({ create: { width: 1200, height: 1200, channels: 3, background: "#fff" } }).png().toBuffer();
    expect((await normalizeUpload(white)).warnings).not.toContain("dark");
  });
});

import { resolveDataDir } from "../src/index.js";
import { join } from "node:path";

describe("데이터 폴더 경로", () => {
  it("상대 경로는 실행 위치가 아니라 워크스페이스 루트 기준(서버·워커가 같은 저장소를 봄)", () => {
    const root = join(__dirname, "..", "..", "..");
    expect(resolveDataDir(".data/blobs", join(root, "apps", "server"))).toBe(join(root, ".data/blobs"));
    expect(resolveDataDir(".data/blobs", join(root, "apps", "worker"))).toBe(join(root, ".data/blobs"));
    expect(resolveDataDir("/abs/blobs")).toBe("/abs/blobs");
  });
});
