import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Vertex AI 호출용 OAuth 액세스 토큰(F-45). 자격 증명 파일(GOOGLE_APPLICATION_CREDENTIALS)에서
 * authorized_user(gcloud 로그인 refresh token) 또는 service_account(개인 키 JWT)를 읽어 토큰을 받습니다.
 * 토큰은 메모리에만 짧게 캐시하고 로그·DB·응답에 남기지 않습니다.
 */
export interface TokenSource {
  token(): Promise<string>;
}

type Credential =
  | { type: "authorized_user"; client_id: string; client_secret: string; refresh_token: string }
  | { type: "service_account"; client_email: string; private_key: string; token_uri?: string };

const TOKEN_URI = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";

export class GoogleTokenError extends Error {}

export function parseCredential(raw: string): Credential {
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new GoogleTokenError("Vertex 자격 증명 파일 형식이 올바르지 않습니다.");
  }
  if (c.type === "authorized_user" && c.client_id && c.client_secret && c.refresh_token) return c as Credential;
  if (c.type === "service_account" && c.client_email && c.private_key) return c as Credential;
  throw new GoogleTokenError("Vertex 자격 증명은 authorized_user 또는 service_account여야 합니다.");
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

export class GoogleTokenSource implements TokenSource {
  private cached: { value: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;
  private readonly doFetch: typeof fetch;

  constructor(
    private readonly cred: Credential,
    opts: { fetch?: typeof fetch } = {},
  ) {
    this.doFetch = opts.fetch ?? fetch;
  }

  static fromFile(path: string, opts: { fetch?: typeof fetch } = {}) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      throw new GoogleTokenError("Vertex 자격 증명 파일을 읽을 수 없습니다.");
    }
    return new GoogleTokenSource(parseCredential(raw), opts);
  }

  async token(): Promise<string> {
    // 만료 1분 전까지 재사용
    if (this.cached && this.cached.expiresAt - 60_000 > Date.now()) return this.cached.value;
    this.inflight ??= this.fetchToken().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async fetchToken(): Promise<string> {
    const c = this.cred;
    let body: URLSearchParams;
    let uri = TOKEN_URI;
    if (c.type === "authorized_user") {
      body = new URLSearchParams({ grant_type: "refresh_token", client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token });
    } else {
      uri = c.token_uri ?? TOKEN_URI;
      const now = Math.floor(Date.now() / 1000);
      const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: c.client_email, scope: SCOPE, aud: uri, iat: now, exp: now + 3600 }))}`;
      const sig = createSign("RSA-SHA256").update(unsigned).sign(c.private_key);
      body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(sig)}` });
    }
    let res: Response;
    try {
      res = await this.doFetch(uri, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new GoogleTokenError("Vertex 인증 서버에 연결할 수 없습니다.");
    }
    const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
    if (!res.ok || !json?.access_token) throw new GoogleTokenError("Vertex 인증에 실패했습니다. 자격 증명을 확인하세요.");
    this.cached = { value: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
    return json.access_token;
  }
}
