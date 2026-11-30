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
const renderer = (f: typeof fetch) => new GeminiImageRenderer({ apiKey: KEY, model: "img-model", fetch: f, backoffMs: 0 });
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
