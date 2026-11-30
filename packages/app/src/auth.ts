import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { schema, isUniqueViolation, type Db } from "@crm/db";
import { MSG, looksLikeEmail, nicknameKey, normalizeNickname, validateNickname, validatePassword } from "@crm/domain";
import { AppError, badRequest, conflict } from "./errors.js";

interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

function scrypt(pw: string, salt: Buffer, keylen: number, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(pw, salt, keylen, { ...params, maxmem: 256 * params.N * params.r + 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AuthConfig {
  /** scrypt 비용(2의 거듭제곱). 운영 기본 2^15, 테스트는 낮춰서 씁니다. */
  scryptN: number;
  limits: {
    signupPerIp: { max: number; windowMs: number };
    loginPerIp: { max: number; windowMs: number };
    loginPerId: { max: number; windowMs: number };
  };
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  scryptN: 1 << 15,
  limits: {
    signupPerIp: { max: 10, windowMs: 60 * 60 * 1000 },
    loginPerIp: { max: 30, windowMs: 15 * 60 * 1000 },
    loginPerId: { max: 10, windowMs: 15 * 60 * 1000 },
  },
};

const KEYLEN = 64;

export async function hashPassword(password: string, N: number): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, KEYLEN, { N, r: 8, p: 1 });
  return `scrypt$${N}$8$1$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[4]!, "base64");
  const expected = Buffer.from(parts[5]!, "base64");
  const key = await scrypt(password.normalize("NFKC"), salt, expected.length, {
    N: Number(parts[1]),
    r: Number(parts[2]),
    p: Number(parts[3]),
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest();

export interface SessionUser {
  id: string;
  nickname: string;
}

export class AuthService {
  private readonly dummyHash: Promise<string>;

  constructor(
    private readonly db: Db,
    private readonly config: AuthConfig = DEFAULT_AUTH_CONFIG,
  ) {
    // 없는 아이디로 로그인할 때도 같은 비용의 해시 비교를 해서 응답 시간 차이를 줄입니다.
    this.dummyHash = hashPassword(randomBytes(16).toString("hex"), config.scryptN);
  }

  /** 레이트 리밋: 창 안의 기록 수가 한도 이상이면 429(사용자·IP별, 11장 #10) */
  private async hit(bucket: string, limit: { max: number; windowMs: number }): Promise<void> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.rateLimitHits)
      .where(and(eq(schema.rateLimitHits.bucket, bucket), gt(schema.rateLimitHits.at, sql`now() - make_interval(secs => ${limit.windowMs / 1000})`)));
    if ((row?.n ?? 0) >= limit.max) throw new AppError(429, MSG.rateLimited, "rate_limited");
    await this.db.insert(schema.rateLimitHits).values({ bucket });
  }

  private async createSession(userId: string): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.db.insert(schema.sessions).values({ userId, tokenHash: hashToken(token), expiresAt });
    return { token, expiresAt };
  }

  async checkNickname(raw: string): Promise<{ available: boolean }> {
    if (validateNickname(raw)) return { available: false };
    const rows = await this.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.nicknameKey, nicknameKey(raw)))
      .limit(1);
    return { available: rows.length === 0 };
  }

  async signup(input: { nickname: string; password: string }, ip: string) {
    const nickErr = validateNickname(input.nickname);
    if (nickErr) throw badRequest(nickErr);
    const pwErr = validatePassword(input.password);
    if (pwErr) throw badRequest(pwErr);
    await this.hit(`signup:ip:${ip}`, this.config.limits.signupPerIp);
    if (!(await this.checkNickname(input.nickname)).available) throw conflict(MSG.nicknameTaken, "nickname_taken");
    const passwordHash = await hashPassword(input.password, this.config.scryptN);
    // 해시하는 동안 같은 닉네임이 먼저 가입했을 수 있으므로 유니크 제약으로 다시 확인합니다(409).
    let user: { id: string; nickname: string } | undefined;
    try {
      [user] = await this.db
        .insert(schema.users)
        .values({ nickname: normalizeNickname(input.nickname), nicknameKey: nicknameKey(input.nickname), passwordHash })
        .returning({ id: schema.users.id, nickname: schema.users.nickname });
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict(MSG.nicknameTaken, "nickname_taken");
      throw err;
    }
    const session = await this.createSession(user!.id);
    return { user: user!, ...session };
  }

  async login(input: { identifier: string; password: string }, ip: string) {
    const identifier = input.identifier ?? "";
    const isEmail = looksLikeEmail(identifier);
    const id = isEmail ? identifier.trim().toLowerCase() : nicknameKey(identifier);
    await this.hit(`login:ip:${ip}`, this.config.limits.loginPerIp);
    await this.hit(`login:id:${id}`, this.config.limits.loginPerId);
    const [user] = await this.db
      .select()
      .from(schema.users)
      .where(isEmail ? eq(schema.users.legacyEmail, id) : eq(schema.users.nicknameKey, id))
      .limit(1);
    const ok = await verifyPassword(input.password ?? "", user?.passwordHash ?? (await this.dummyHash));
    if (!user || !ok) throw new AppError(401, MSG.loginFailed, "login_failed");
    // 로그인할 때 만료된 세션과 오래된 레이트 리밋 기록을 정리합니다(F-02).
    await this.db.delete(schema.sessions).where(lt(schema.sessions.expiresAt, new Date()));
    await this.db.delete(schema.rateLimitHits).where(lt(schema.rateLimitHits.at, sql`now() - interval '1 day'`));
    const session = await this.createSession(user.id);
    return { user: { id: user.id, nickname: user.nickname }, ...session };
  }

  async sessionUser(token: string | undefined): Promise<SessionUser | null> {
    if (!token) return null;
    const rows = await this.db
      .select({ id: schema.users.id, nickname: schema.users.nickname })
      .from(schema.sessions)
      .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
      .where(and(eq(schema.sessions.tokenHash, hashToken(token)), gt(schema.sessions.expiresAt, new Date())))
      .limit(1);
    return rows[0] ?? null;
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.db.delete(schema.sessions).where(eq(schema.sessions.tokenHash, hashToken(token)));
  }
}
