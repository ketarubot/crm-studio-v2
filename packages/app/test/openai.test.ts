import { describe, expect, it } from "vitest";
import { OpenAiTextModel, ProviderError, providerConfigFromEnv, providerStatus } from "../src/index.js";

const SECRET = "sk-test-SECRET-DO-NOT-LEAK";
const req = { purpose: "generate.copy", system: "s", user: "u", schemaName: "copy_candidate", schema: { type: "object" } };

function mockFetch(responses: { status: number; body: unknown; headers?: Record<string, string> }[]) {
  const seen: RequestInit[] = [];
  const f = (async (_url: string, init: RequestInit) => {
    seen.push(init);
    const r = responses.shift();
    if (!r) throw new Error("응답 없음");
    return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} });
  }) as unknown as typeof fetch;
  return { f, seen };
}
const model = (f: typeof fetch) => new OpenAiTextModel({ apiKey: SECRET, baseUrl: "https://example.test/v1", model: "test-model", fetch: f, backoffMs: 0 });
const ok = (data: unknown) => ({ status: 200, body: { id: "resp_1", output_text: JSON.stringify(data), usage: { input_tokens: 10, output_tokens: 5 } } });

async function failure(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    return e as ProviderError;
  }
  throw new Error("실패해야 합니다");
}

describe("OpenAI 텍스트 어댑터", () => {
  it("구조화 출력 요청을 보내고 JSON과 출처(호출 기록)를 돌려줌", async () => {
    const { f, seen } = mockFetch([ok({ title: "t" })]);
    const out = await model(f).generateJson(req);
    expect(out.data).toEqual({ title: "t" });
    expect(out.calls).toEqual([expect.objectContaining({ provider: "openai", model: "test-model", outcome: "ok", responseId: "resp_1", usage: { input_tokens: 10, output_tokens: 5 } })]);
    expect(out.calls[0]!.promptSha256).toMatch(/^[0-9a-f]{64}$/);
    const body = JSON.parse(String(seen[0]!.body));
    expect(body.text.format).toMatchObject({ type: "json_schema", name: "copy_candidate", strict: true });
  });

  it("5xx는 지수 백오프로 재시도하고, 실패한 시도도 기록", async () => {
    const { f } = mockFetch([{ status: 500, body: {} }, { status: 503, body: {} }, ok({ a: 1 })]);
    const out = await model(f).generateJson(req);
    expect(out.calls.map((c) => c.outcome)).toEqual(["provider_error", "provider_error", "ok"]);
  });

  it("5xx가 4회 재시도 뒤에도 계속되면 중단", async () => {
    const { f } = mockFetch(Array.from({ length: 5 }, () => ({ status: 500, body: {} })));
    const e = await failure(model(f).generateJson(req));
    expect(e.kind).toBe("failed");
    expect(e.calls).toHaveLength(5);
  });

  it("할당량 초과는 즉시 멈춤(rate_limited, 재시도 없음)", async () => {
    const { f, seen } = mockFetch([{ status: 429, body: { error: { code: "insufficient_quota", message: `quota for ${SECRET}` } } }]);
    const e = await failure(model(f).generateJson(req));
    expect(e.kind).toBe("rate_limited");
    expect(seen).toHaveLength(1);
    expect(e.message).toContain("할당량");
  });

  it("일시적 429는 최대 3회 재시도 후 rate_limited", async () => {
    const { f, seen } = mockFetch(Array.from({ length: 4 }, () => ({ status: 429, body: { error: { code: "rate_limit_exceeded" } }, headers: { "retry-after": "1" } })));
    const e = await failure(model(f).generateJson(req));
    expect(e.kind).toBe("rate_limited");
    expect(seen).toHaveLength(4);
  });

  it("원본 오류 문자열과 키는 메시지·기록에 남지 않음", async () => {
    const { f } = mockFetch([{ status: 401, body: { error: { message: `Incorrect API key ${SECRET}` } } }]);
    const e = await failure(model(f).generateJson(req));
    expect(e.message).toBe("AI 제공자 인증에 실패했습니다. API 키를 확인하세요.");
    expect(JSON.stringify(e.calls)).not.toContain(SECRET);
    expect(JSON.stringify(e.calls)).not.toContain("Incorrect");
  });

  it("JSON이 아닌 응답은 검증 실패(invalid)로 기록", async () => {
    const { f } = mockFetch([{ status: 200, body: { id: "r", output_text: "not json" } }]);
    const e = await failure(model(f).generateJson(req));
    expect(e.calls[0]!.outcome).toBe("invalid");
  });
});

describe("제공자 설정(11장 #2)", () => {
  it("키·모델이 없으면 미설정, 모델 이름 형식 검증", () => {
    expect(providerStatus(providerConfigFromEnv({}))).toEqual({ text: false, vision: false, image: false, embedding: false });
    expect(providerStatus(providerConfigFromEnv({ OPENAI_API_KEY: "k", OPENAI_TEXT_MODEL: "model-a" }))).toMatchObject({ text: true });
    expect(() => providerConfigFromEnv({ OPENAI_TEXT_MODEL: "bad model!" })).toThrow("형식");
  });
});

describe("OpenAI 임베딩 어댑터(F-14)", () => {
  it("묶음 1번 = 호출 1건, index 순서로 정렬, 429는 rate_limited", async () => {
    const { OpenAiEmbedder, ProviderError } = await import("../src/index.js");
    let body: { input: string[] } | null = null;
    const ok = new OpenAiEmbedder({
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      model: "emb",
      fetch: (async (_u: string, init: RequestInit) => {
        body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 4 } }), { status: 200 });
      }) as never,
    });
    const r = await ok.embed(["a", "b"], "rag.index");
    expect(body!.input).toEqual(["a", "b"]);
    expect(r.vectors).toEqual([[1, 0], [0, 1]]);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.outcome).toBe("ok");
    const limited = new OpenAiEmbedder({ apiKey: "k", baseUrl: "https://example.test/v1", model: "emb", fetch: (async () => new Response("{}", { status: 429 })) as never });
    const err = await limited.embed(["a"], "rag.query").catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.kind).toBe("rate_limited");
    expect(err.calls[0].outcome).toBe("rate_limited");
  });
});
