import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { GeminiImageRenderer, ProviderError, nearestAspect } from "../src/index.js";

const KEY = "AIza-SECRET-KEY";
async function png() {
  return (await sharp({ create: { width: 40, height: 30, channels: 3, background: "#09f" } }).png().toBuffer()).toString("base64");
}
function mock(responses: { status: number; body: unknown }[]) {
  const seen: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const r = responses.shift()!;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { f, seen };
}
const renderer = (f: typeof fetch) => new GeminiImageRenderer({ auth: { kind: "api_key", apiKey: KEY }, model: "img-model", fetch: f, backoffMs: 0 });
const input = { slotKey: "pod_a/0/main", aspectRatio: "4:3", prompt: "p", references: [{ mime: "image/jpeg", data: new Uint8Array([1, 2, 3]) }] };

describe("Gemini 이미지 어댑터", () => {
  it("레퍼런스를 inline_data로 보내고 비율을 지원 목록에 맞춤, 이미지와 호출 기록을 돌려줌", async () => {
    const { f, seen } = mock([{ status: 200, body: { responseId: "r1", candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: await png() } }] } }] } }]);
    const out = await renderer(f).render(input);
    expect([out.width, out.height, out.mime]).toEqual([40, 30, "image/png"]);
    expect(out.calls).toEqual([expect.objectContaining({ provider: "gemini", outcome: "ok", responseId: "r1" })]);
    const body = JSON.parse(String(seen[0]!.init.body));
    expect(body.contents[0].parts[1].inline_data.mime_type).toBe("image/jpeg");
    expect(body.generationConfig.imageConfig.aspectRatio).toBe("4:3");
    expect(seen[0]!.url).not.toContain(KEY); // 키는 헤더로만
    expect(nearestAspect("7:5")).toBe("4:3");
    expect(nearestAspect("2:1")).toBe("16:9");
  });
  it("429는 rate_limited, 5xx는 재시도, 이미지가 없으면 invalid 기록, 키는 남기지 않음", async () => {
    const r429 = await renderer(mock([{ status: 429, body: { error: { message: KEY } } }]).f).render(input).catch((e) => e as ProviderError);
    expect((r429 as ProviderError).kind).toBe("rate_limited");
    const { f } = mock([{ status: 500, body: {} }, { status: 200, body: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: await png() } }] } }] } }]);
    expect((await renderer(f).render(input)).calls.map((c) => c.outcome)).toEqual(["provider_error", "ok"]);
    const none = (await renderer(mock([{ status: 200, body: { candidates: [{ content: { parts: [{ text: "안전 필터" }] } }] } }]).f).render(input).catch((e) => e)) as ProviderError;
    expect(none.calls[0]!.outcome).toBe("invalid");
    expect(JSON.stringify([r429, none])).not.toContain(KEY);
  });
});

describe("Vertex AI 경로(F-45, F-46)", () => {
  it("refresh token으로 받은 토큰을 메모리에 캐시하고 Bearer로 보냄, 리전 global은 공용 엔드포인트", async () => {
    const { GoogleTokenSource, providerConfigFromEnv } = await import("../src/index.js");
    let tokenCalls = 0;
    const tokenFetch = (async (_u: string, init: RequestInit) => {
      tokenCalls++;
      expect(String(init.body)).toContain("grant_type=refresh_token");
      return new Response(JSON.stringify({ access_token: "ya29.TOKEN", expires_in: 3600 }), { status: 200 });
    }) as unknown as typeof fetch;
    const tokens = new GoogleTokenSource({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" }, { fetch: tokenFetch });
    const ok = { status: 200, body: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: await png() } }] } }] } };
    const { f, seen } = mock([ok, ok]);
    const r = new GeminiImageRenderer({ auth: { kind: "vertex", project: "my-proj-1", location: "global", tokens }, model: "img-model", fetch: f, backoffMs: 0 });
    const out = await r.render(input);
    await r.render(input);
    expect(tokenCalls).toBe(1);
    expect(out.calls[0]!.provider).toBe("vertex");
    expect(seen[0]!.url).toBe("https://aiplatform.googleapis.com/v1/projects/my-proj-1/locations/global/publishers/google/models/img-model:generateContent");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer ya29.TOKEN");
    expect(() => providerConfigFromEnv({ GEMINI_AUTH_MODE: "vertex", GOOGLE_CLOUD_PROJECT: "Bad_Project", GEMINI_IMAGE_MODEL: "m" })).toThrow("GOOGLE_CLOUD_PROJECT");
    expect(providerConfigFromEnv({ GEMINI_AUTH_MODE: "vertex", GOOGLE_CLOUD_PROJECT: "my-proj-1", GOOGLE_CLOUD_LOCATION: "us-central1", GOOGLE_APPLICATION_CREDENTIALS: "/x.json", GEMINI_IMAGE_MODEL: "m" }).gemini).toMatchObject({ mode: "vertex", location: "us-central1" });
  });

  it("토큰 교환 실패는 검증된 문장으로 실패(과금 호출 기록 없음)", async () => {
    const { GoogleTokenSource } = await import("../src/index.js");
    const tokens = new GoogleTokenSource({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" }, { fetch: (async () => new Response("{}", { status: 400 })) as unknown as typeof fetch });
    const r = new GeminiImageRenderer({ auth: { kind: "vertex", project: "my-proj-1", location: "global", tokens }, model: "m", fetch: mock([]).f });
    const err = await r.render(input).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toBe("Vertex 인증에 실패했습니다. 자격 증명을 확인하세요.");
    expect(err.calls).toEqual([]);
  });
});
