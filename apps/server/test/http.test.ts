import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AUTH_CONFIG, LocalBlobStore, drainJobs } from "@crm/app";
import { buildApp, SESSION_COOKIE } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { testDb } from "../../../test/db.js";
import { RUN, makeDeps, samplePhoto, threePodInput } from "../../../packages/app/test/fixtures.js";

const h = testDb();
afterAll(() => h.close());

const ORIGIN = "https://studio.example.test";
// 주입 요청은 모두 127.0.0.1에서 오므로 공용 테스트 앱은 IP 한도를 넉넉히 둡니다(한도 자체는 별도 테스트).
const TEST_LIMITS = { ...DEFAULT_AUTH_CONFIG.limits, signupPerIp: { max: 10_000, windowMs: 60_000 }, loginPerIp: { max: 10_000, windowMs: 60_000 } };
function makeApp(over: Partial<ServerConfig> = {}, limits = TEST_LIMITS) {
  return buildApp({
    db: h.db,
    config: { publicOrigin: ORIGIN, basePath: "", bodyLimit: 64 * 1024, authBodyLimit: 4 * 1024, uploadBodyLimit: 8 * 1024 * 1024, trustProxy: false, ...over },
    auth: { scryptN: 1 << 10, limits },
    blobs: new LocalBlobStore(mkdtempSync(join(tmpdir(), "crm-http-blobs-"))),
  });
}
const app = makeApp();
afterAll(() => app.close());

const nick = () => `닉${randomBytes(3).toString("hex")}`;
const post = (url: string, payload: unknown, cookie?: string, origin: string | null = ORIGIN) =>
  app.inject({
    method: "POST",
    url,
    payload: payload as object,
    headers: { ...(origin ? { origin } : {}), ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}) },
  });
const get = (url: string, cookie?: string) => app.inject({ method: "GET", url, headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
const sessionOf = (res: { cookies: { name: string; value: string }[] }) => res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? "";

async function signup() {
  const nickname = nick();
  const res = await post("/api/auth/signup", { nickname, password: "password123" });
  expect(res.statusCode).toBe(201);
  return { nickname, cookie: sessionOf(res), user: res.json().user as { id: string } };
}

describe("인증(F-01~F-03)", () => {
  it("가입하면 바로 세션 발급: httpOnly, SameSite=Strict, https면 Secure, 7일", async () => {
    const res = await post("/api/auth/signup", { nickname: nick(), password: "password123" });
    expect(res.statusCode).toBe(201);
    const c = res.cookies.find((x) => x.name === SESSION_COOKIE)!;
    expect(c.httpOnly).toBe(true);
    expect(c.sameSite).toBe("Strict");
    expect(c.secure).toBe(true);
    expect(c.maxAge).toBe(7 * 24 * 3600);
    expect(c.value).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32바이트
    // 서버에는 해시만 저장
    const sessions = await h.db.select().from(schema.sessions).where(eq(schema.sessions.userId, res.json().user.id));
    expect(sessions[0]!.tokenHash.toString("base64url")).not.toBe(c.value);
    const me = await get("/api/auth/me", c.value);
    expect(me.json().user.id).toBe(res.json().user.id);
  });

  it("닉네임은 대소문자·전각을 구분하지 않고 중복이면 409", async () => {
    const base = `Ab${randomBytes(3).toString("hex")}`;
    expect((await post("/api/auth/signup", { nickname: base, password: "password123" })).statusCode).toBe(201);
    const dup = await post("/api/auth/signup", { nickname: base.toLowerCase(), password: "password123" });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe("이미 사용 중인 닉네임입니다.");
    expect((await post("/api/auth/check-nickname", { nickname: base.toUpperCase() })).json()).toEqual({ available: false });
    expect((await post("/api/auth/check-nickname", { nickname: nick() })).json()).toEqual({ available: true });
  });

  it("동시에 같은 닉네임으로 가입해도 한 명만 성공(나머지 409)", async () => {
    const n = nick();
    const results = await Promise.all(Array.from({ length: 4 }, () => post("/api/auth/signup", { nickname: n, password: "password123" })));
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(3);
  });

  it("형식 검증: 닉네임·비밀번호 길이", async () => {
    expect((await post("/api/auth/signup", { nickname: "a", password: "password123" })).json().error).toContain("2~20자");
    expect((await post("/api/auth/signup", { nickname: nick(), password: "short" })).json().error).toBe("비밀번호는 8~128자여야 합니다.");
  });

  it("로그인 실패는 같은 문구의 401(없는 아이디·틀린 비밀번호)", async () => {
    const { nickname } = await signup();
    const wrong = await post("/api/auth/login", { identifier: nickname, password: "wrongpass1" });
    const missing = await post("/api/auth/login", { identifier: nick(), password: "password123" });
    expect(wrong.statusCode).toBe(401);
    expect(missing.statusCode).toBe(401);
    expect(wrong.json().error).toBe("로그인 정보가 올바르지 않습니다.");
    expect(missing.json().error).toBe(wrong.json().error);
    const ok = await post("/api/auth/login", { identifier: nickname.toUpperCase(), password: "password123" });
    expect(ok.statusCode).toBe(200);
  });

  it("로그아웃하면 세션이 사라지고 쿠키가 지워짐", async () => {
    const { cookie } = await signup();
    const res = await post("/api/auth/logout", {}, cookie);
    expect(res.statusCode).toBe(204);
    expect((await get("/api/auth/me", cookie)).statusCode).toBe(401);
  });

  it("가입 레이트 리밋은 IP별(429)", async () => {
    const limited = makeApp({ trustProxy: true }, { ...TEST_LIMITS, signupPerIp: { max: 1, windowMs: 60_000 } });
    const ip = `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
    const attempt = () =>
      limited.inject({ method: "POST", url: "/api/auth/signup", payload: { nickname: nick(), password: "password123" }, headers: { origin: ORIGIN, "x-forwarded-for": ip } });
    expect((await attempt()).statusCode).toBe(201);
    expect((await attempt()).statusCode).toBe(429);
    await limited.close();
  });

  it("로그인 레이트 리밋은 아이디별(429)", async () => {
    const limited = makeApp({}, { ...TEST_LIMITS, loginPerId: { max: 2, windowMs: 60_000 } });
    const id = nick();
    const attempt = () => limited.inject({ method: "POST", url: "/api/auth/login", payload: { identifier: id, password: "x".repeat(8) }, headers: { origin: ORIGIN } });
    expect((await attempt()).statusCode).toBe(401);
    expect((await attempt()).statusCode).toBe(401);
    const third = await attempt();
    expect(third.statusCode).toBe(429);
    expect(third.json().error).toBe("요청이 너무 많습니다. 잠시 후 다시 시도하세요.");
    await limited.close();
  });
});

describe("API 게이트", () => {
  it("POST는 Origin이 공개 Origin과 같아야 함(없거나 다르면 403)", async () => {
    expect((await post("/api/auth/signup", { nickname: nick(), password: "password123" }, undefined, null)).statusCode).toBe(403);
    const res = await post("/api/auth/signup", { nickname: nick(), password: "password123" }, undefined, "https://evil.example");
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("허용되지 않은 출처의 요청입니다.");
  });

  it("인증 요청 본문은 4KB, 일반 요청은 64KB를 넘으면 413", async () => {
    const big = await post("/api/auth/signup", { nickname: nick(), password: "p".repeat(5000) });
    expect(big.statusCode).toBe(413);
    expect(big.json().error).toBe("요청 본문이 너무 큽니다.");
    const { cookie } = await signup();
    const huge = await post("/api/projects", { ...threePodInput(), pad: "x".repeat(70 * 1024) }, cookie);
    expect(huge.statusCode).toBe(413);
  });

  it("세션이 없으면 401, 오류 형식은 {error}", async () => {
    const res = await get("/api/projects");
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "로그인이 필요합니다." });
  });

  it("검증 오류는 한국어 메시지의 400", async () => {
    const { cookie } = await signup();
    const res = await post("/api/projects", { brief: { persona: "custom" }, pods: [] }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/[가-힣]/);
  });

  it("하위 경로 배포: BASE_PATH 아래에서만 응답하고 쿠키 경로도 맞춤", async () => {
    const sub = makeApp({ basePath: "/studio" });
    const res = await sub.inject({ method: "POST", url: "/studio/api/auth/signup", payload: { nickname: nick(), password: "password123" }, headers: { origin: ORIGIN } });
    expect(res.statusCode).toBe(201);
    expect(res.cookies.find((c) => c.name === SESSION_COOKIE)!.path).toBe("/studio");
    expect((await sub.inject({ method: "GET", url: "/api/config" })).statusCode).toBe(404);
    await sub.close();
  });
});

describe("프로젝트 소유권과 단계 API", () => {
  it("만들기 → 목록 → 생성(202) → 선택 → 기록, 남의 프로젝트와 잘못된 id는 404", async () => {
    const a = await signup();
    const created = await post("/api/projects", threePodInput(), a.cookie);
    expect(created.statusCode).toBe(201);
    const id = created.json().project.id as string;

    const list = await get("/api/projects", a.cookie);
    expect(list.json().projects[0]).toMatchObject({ id, product_names: ["갤럭시 Z 폴드8", "갤럭시 버즈"], persona: "gaming" });

    const gen = await post(`/api/projects/${id}/generate`, { stage: "order" }, a.cookie);
    expect(gen.statusCode).toBe(202);
    expect(gen.json().job.status).toBe("queued");
    await drainJobs(makeDeps(h.db), RUN);

    const view = (await get(`/api/projects/${id}`, a.cookie)).json().project;
    const variantId = view.stages[0].generation.variants[0].id;
    const sel = await post(`/api/projects/${id}/select`, { stage: "order", variant_id: variantId, reviewer: "김검수", note: "혜택 먼저" }, a.cookie);
    expect(sel.statusCode).toBe(200);
    expect(sel.json().project.stages[1].status).toBe("ready");

    const hist = (await get(`/api/projects/${id}/history`, a.cookie)).json().events;
    expect(hist.map((e: { event: string }) => e.event)).toEqual(["select", "project_created"]);
    expect(hist[0].at).toMatch(/Z$/);

    const b = await signup();
    expect((await get(`/api/projects/${id}`, b.cookie)).statusCode).toBe(404);
    expect((await get(`/api/projects/${id}/history`, b.cookie)).statusCode).toBe(404);
    expect((await post(`/api/projects/${id}/generate`, { stage: "order" }, b.cookie)).statusCode).toBe(404);
    expect((await get(`/api/projects/not-a-uuid`, a.cookie)).statusCode).toBe(404);
    expect((await get("/api/projects", b.cookie)).json().projects).toEqual([]);
  });

  it("정책 파일이 없는 로케일은 저장할 때 거부", async () => {
    const a = await signup();
    const res = await post("/api/projects", { ...threePodInput(), settings: { target_locales: ["xx-YY"] } }, a.cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("정책 파일이 없는 로케일은 저장할 수 없습니다: xx-YY");
  });
});

describe("3단계 경로", () => {
  it("프리셋·입력 안내, 예제로 시작, 설정·브리프·POD 구조 저장", async () => {
    const a = await signup();
    const presets = (await get("/api/presets", a.cookie)).json();
    expect(presets.personas.map((p: { key: string }) => p.key)).toEqual(["gaming", "fashion", "work"]);
    expect(presets.field_help.productName.placeholder).toBe("예: 갤럭시 Z 폴드8");
    expect(presets.locales).toEqual(["ko-KR", "en-US"]);

    const ex = await post("/api/projects/example", {}, a.cookie);
    expect(ex.statusCode).toBe(201);
    const project = ex.json().project;
    expect(project.estimate.images).toBe(9);

    const s = await post(`/api/projects/${project.id}/settings`, { target_locales: ["en-US"], expected_revision: project.revision }, a.cookie);
    expect(s.statusCode).toBe(200);
    expect(s.json().project.settings.target_locales).toEqual(["en-US"]);
    const stale = await post(`/api/projects/${project.id}/settings`, { target_locales: [], expected_revision: project.revision }, a.cookie);
    expect(stale.statusCode).toBe(409);

    const b = await post(`/api/projects/${project.id}/brief`, { brief: { persona: "work", intensity: "low" } }, a.cookie);
    expect(b.json().project.brief.persona).toBe("work");

    const pods = project.pods.slice(0, 2);
    const pr = await post(`/api/projects/${project.id}/pods`, { pods }, a.cookie);
    expect(pr.json().project.pod_version).toBe(2);
    expect(pr.json().project.pods).toHaveLength(2);
  });
});

describe("4단계 경로", () => {
  it("피드백·라운드·편집 경로, 제공자 없으면 AI 수정 제안 503, 설정에 제공자 여부", async () => {
    const a = await signup();
    expect((await get("/api/config", a.cookie)).json().providers.text).toBe(false);
    const id = (await post("/api/projects", threePodInput(), a.cookie)).json().project.id as string;
    await post(`/api/projects/${id}/generate`, { stage: "order" }, a.cookie);
    await drainJobs(makeDeps(h.db), RUN);
    const v = (await get(`/api/projects/${id}`, a.cookie)).json().project;
    const variant = v.stages[0].generation.variants[0];
    const fb = await post(`/api/projects/${id}/feedback`, { stage: "order", reviewer: "김검수", items: [{ variant_id: variant.id, verdict: "keep", keep: "좋음" }] }, a.cookie);
    expect(fb.statusCode).toBe(200);
    const rounds = (await get(`/api/projects/${id}/rounds/order`, a.cookie)).json().rounds;
    expect(rounds[0].feedback_count).toBe(1);
    expect((await get(`/api/projects/${id}/rounds/nope`, a.cookie)).statusCode).toBe(404);
    const sug = await post(`/api/projects/${id}/suggest-candidate`, { stage: "order", variant_id: variant.id, instruction: "혜택 먼저" }, a.cookie);
    expect(sug.statusCode).toBe(503);
    expect(sug.json().error).toBe("AI 제공자가 설정되지 않았습니다.");
  });
});

describe("5단계 경로", () => {
  it("레퍼런스 업로드(64KB 넘는 본문 허용, 8MB 한도), 파일은 소유자만, 특징 필드 경로", async () => {
    const a = await signup();
    const project = (await post("/api/projects", threePodInput(), a.cookie)).json().project;
    const pid = project.products[0].id as string;
    const photo = await samplePhoto(3, { width: 1600, height: 1200 });
    expect(photo.length).toBeGreaterThan(64 * 1024);
    const up = await post(`/api/projects/${project.id}/products/${pid}/references`, { action: "add", name: "fold.png", data_base64: photo }, a.cookie);
    expect(up.statusCode).toBe(200);
    const ref = up.json().project.products[0].references[0];
    const file = await get(`/api/projects/${project.id}/references/${ref.id}`, a.cookie);
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe("image/jpeg");
    const b = await signup();
    expect((await get(`/api/projects/${project.id}/references/${ref.id}`, b.cookie)).statusCode).toBe(404);
    const huge = await post(`/api/projects/${project.id}/products/${pid}/references`, { action: "add", name: "x.png", data_base64: "A".repeat(9 * 1024 * 1024) }, a.cookie);
    expect(huge.statusCode).toBe(413);
    const fields = await post(`/api/projects/${project.id}/products/${pid}/feature-fields`, { mode: "category" }, a.cookie);
    expect(fields.json().project.products[0].features.draft.fields.length).toBeGreaterThan(3);
    const analyze = await post(`/api/projects/${project.id}/products/${pid}/analyze`, {}, a.cookie);
    expect(analyze.statusCode).toBe(503);
  });
});

describe("배포: 웹 빌드 제공과 하위 경로(F-45~F-47)", () => {
  it("BASE_PATH 아래에서 정적 파일·SPA 대체, 빌드 폴더 밖은 막고 API 404는 JSON", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const dist = mkdtempSync(join(tmpdir(), "crm-web-dist-"));
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "index.html"), "<!doctype html><title>studio</title>");
    writeFileSync(join(dist, "assets", "app-abc.js"), "console.log(1)");
    const a = buildApp({
      db: h.db,
      config: { publicOrigin: ORIGIN, basePath: "/studio", bodyLimit: 64 * 1024, authBodyLimit: 4 * 1024, uploadBodyLimit: 8 * 1024 * 1024, trustProxy: false },
      blobs: new LocalBlobStore(mkdtempSync(join(tmpdir(), "crm-http-blobs-"))),
      webDist: dist,
    });
    const js = await a.inject({ method: "GET", url: "/studio/assets/app-abc.js" });
    expect(js.statusCode).toBe(200);
    expect(js.headers["content-type"]).toContain("text/javascript");
    expect(js.headers["cache-control"]).toContain("immutable");
    const spa = await a.inject({ method: "GET", url: "/studio/p/abc/order" });
    expect(spa.body).toContain("<title>studio</title>");
    expect(spa.headers["cache-control"]).toBe("no-cache");
    const escape = await a.inject({ method: "GET", url: "/studio/..%2F..%2Fetc%2Fpasswd" });
    expect(escape.body).not.toContain("root:");
    expect((await a.inject({ method: "GET", url: "/other" })).statusCode).toBe(404);
    const api404 = await a.inject({ method: "GET", url: "/studio/api/nope" });
    expect(api404.statusCode).toBe(401);
    expect((await a.inject({ method: "GET", url: "/studio/api/config" })).statusCode).toBe(200);
    await a.close();
  });

  it("리포트·오류 기록 조회는 세션이 필요하고 AI를 부르지 않음", async () => {
    const { cookie } = await signup();
    expect((await get("/api/reports/quality")).statusCode).toBe(401);
    const res = await get("/api/reports/quality", cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().cost.calls).toBe(0);
    expect((await get("/api/reports/rag-ab", cookie)).json().decision).toBe("hold");
  });
});
