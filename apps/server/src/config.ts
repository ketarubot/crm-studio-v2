export interface ServerConfig {
  /** 공개 Origin(예: https://studio.example.com). POST 요청의 Origin과 정확히 같아야 합니다. */
  publicOrigin: string;
  /** 하위 경로 배포 접두(예: /studio). 루트면 빈 문자열 */
  basePath: string;
  /** 일반 요청 본문 한도(64KB) */
  bodyLimit: number;
  /** 인증 요청 본문 한도(4KB, F-01) */
  authBodyLimit: number;
  /** 이미지 업로드 요청 본문 한도(8MB) */
  uploadBodyLimit: number;
  /** 프록시 뒤에서 X-Forwarded-For를 믿을지 */
  trustProxy: boolean;
}

export function normalizeBasePath(raw: string | undefined): string {
  const v = (raw ?? "").trim();
  if (!v || v === "/") return "";
  if (!/^\/[A-Za-z0-9/_-]*$/.test(v)) throw new Error("BASE_PATH 형식이 올바르지 않습니다.");
  return v.replace(/\/+$/, "");
}

export function normalizeOrigin(raw: string | undefined): string {
  if (!raw) throw new Error("PUBLIC_ORIGIN이 설정되지 않았습니다.");
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("PUBLIC_ORIGIN은 http 또는 https여야 합니다.");
  return u.origin;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    publicOrigin: normalizeOrigin(env.PUBLIC_ORIGIN),
    basePath: normalizeBasePath(env.BASE_PATH),
    bodyLimit: 64 * 1024,
    authBodyLimit: 4 * 1024,
    uploadBodyLimit: 8 * 1024 * 1024,
    trustProxy: env.TRUST_PROXY === "1",
  };
}
