import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * 배포용 정적 파일(웹 빌드) 제공. BASE_PATH 아래의 /api 외 GET만 다루고, 없는 경로는 index.html(SPA)로 돌려줍니다.
 * 경로는 빌드 폴더 밖으로 나갈 수 없습니다. 해시가 붙은 assets/는 오래 캐시합니다.
 */
export function staticFiles(rootDir: string, basePath: string) {
  const root = resolve(rootDir);
  return async (urlPath: string): Promise<{ body: Buffer; type: string; cache: string } | null> => {
    if (basePath && urlPath !== basePath && !urlPath.startsWith(`${basePath}/`)) return null;
    const rel = decodeURIComponent((urlPath.slice(basePath.length) || "/").split("?")[0]!);
    if (rel === "/api" || rel.startsWith("/api/")) return null;
    const target = normalize(join(root, rel));
    if (target !== root && !target.startsWith(root + sep)) return null;
    const file = (await stat(target).catch(() => null))?.isFile() ? target : join(root, "index.html");
    const body = await readFile(file).catch(() => null);
    if (!body) return null;
    const isAsset = file.includes(`${sep}assets${sep}`);
    return { body, type: MIME[extname(file)] ?? "application/octet-stream", cache: isAsset ? "public, max-age=31536000, immutable" : "no-cache" };
  };
}
