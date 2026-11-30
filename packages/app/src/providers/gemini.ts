import sharp from "sharp";
import { sha256Hex } from "@crm/domain";
import { ProviderError, type AiCallRecord, type ImageRenderer, type ImageRenderInput } from "../ports.js";
import { GoogleTokenError, type TokenSource } from "./google-auth.js";

/** Gemini API 키 또는 Vertex AI(OAuth 토큰). 프로젝트 id·리전은 설정에서 형식을 검증합니다. */
export type GeminiAuth = { kind: "api_key"; apiKey: string } | { kind: "vertex"; project: string; location: string; tokens: TokenSource };

export interface GeminiImageOptions {
  auth: GeminiAuth;
  model: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  backoffMs?: number;
}

/** Gemini가 받는 비율 목록. 슬롯 비율과 가장 가까운 값을 고릅니다. */
const SUPPORTED = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
export function nearestAspect(ratio: string): string {
  const [w, h] = ratio.split(":").map(Number);
  const target = (w ?? 4) / (h ?? 3);
  return SUPPORTED.reduce((best, r) => {
    const [a, b] = r.split(":").map(Number);
    const [c, d] = best.split(":").map(Number);
    return Math.abs(a! / b! - target) < Math.abs(c! / d! - target) ? r : best;
  }, "1:1");
}

const MAX_5XX_RETRIES = 4;

/**
 * Gemini 이미지 생성 어댑터(Q5: 이미지는 Gemini/Vertex). 429는 rate_limited(저장된 작업 재개),
 * 5xx는 지수 백오프로 최대 4회. 원본 오류 문자열은 남기지 않습니다(원칙 6).
 */
export class GeminiImageRenderer implements ImageRenderer {
  readonly acceptsReferences = true;
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: GeminiImageOptions) {
    this.doFetch = opts.fetch ?? fetch;
  }

  async render(input: ImageRenderInput) {
    const refs = input.references ?? [];
    const promptSha256 = sha256Hex(JSON.stringify([this.opts.model, input.prompt, input.aspectRatio, refs.map((r) => sha256Hex(r.data))]));
    const base = { purpose: "image.render", provider: this.opts.auth.kind === "vertex" ? "vertex" : "gemini", model: this.opts.model, promptSha256 };
    const calls: AiCallRecord[] = [];
    const body = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ text: input.prompt }, ...refs.map((r) => ({ inline_data: { mime_type: r.mime, data: Buffer.from(r.data).toString("base64") } }))],
        },
      ],
      generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: nearestAspect(input.aspectRatio) } },
    });
    const auth = this.opts.auth;
    const model = encodeURIComponent(this.opts.model);
    const url =
      auth.kind === "api_key"
        ? `${(this.opts.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "")}/models/${model}:generateContent`
        : `${(this.opts.baseUrl ?? `https://${auth.location === "global" ? "" : `${auth.location}-`}aiplatform.googleapis.com/v1`).replace(/\/+$/, "")}/projects/${auth.project}/locations/${auth.location}/publishers/google/models/${model}:generateContent`;
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      let authHeader: Record<string, string>;
      if (auth.kind === "api_key") authHeader = { "x-goog-api-key": auth.apiKey };
      else {
        try {
          authHeader = { authorization: `Bearer ${await auth.tokens.token()}` };
        } catch (err) {
          // 토큰 교환은 과금 호출이 아니므로 기록하지 않습니다. 메시지는 검증된 문장만.
          throw new ProviderError("failed", err instanceof GoogleTokenError ? err.message : "Vertex 인증에 실패했습니다.", calls);
        }
      }
      let res: Response;
      try {
        res = await this.doFetch(url, {
          method: "POST",
          headers: { ...authHeader, "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 180_000),
        });
      } catch (err) {
        const timeout = (err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError";
        calls.push({ ...base, outcome: timeout ? "timeout" : "provider_error", errorCode: timeout ? "timeout" : "network", durationMs: Date.now() - started });
        throw new ProviderError("failed", timeout ? "이미지 제공자 응답 시간이 초과되었습니다." : "이미지 제공자에 연결할 수 없습니다.", calls);
      }
      const durationMs = Date.now() - started;
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (res.ok) {
        const parts = ((json?.candidates as { content?: { parts?: { inlineData?: { mimeType?: string; data?: string }; inline_data?: { mime_type?: string; data?: string } }[] } }[] | undefined)?.[0]?.content?.parts ?? []);
        const img = parts.map((p) => p.inlineData ?? (p.inline_data ? { mimeType: p.inline_data.mime_type, data: p.inline_data.data } : undefined)).find((x) => x?.data);
        const usage = (json?.usageMetadata ?? null) as Record<string, unknown> | null;
        const responseId = typeof json?.responseId === "string" ? json.responseId : null;
        if (!img?.data) {
          // 안전 필터 등으로 이미지가 없으면 과금된 실패로 기록
          calls.push({ ...base, responseId, usage, outcome: "invalid", errorCode: "no_image", durationMs });
          throw new ProviderError("failed", "이미지 제공자가 이미지를 돌려주지 않았습니다(안전 필터 등). 프롬프트를 고쳐 다시 시도하세요.", calls);
        }
        const bytes = Buffer.from(img.data, "base64");
        const meta = await sharp(bytes).metadata().catch(() => null);
        calls.push({ ...base, responseId, usage, outcome: "ok", durationMs });
        return { bytes: new Uint8Array(bytes), mime: img.mimeType ?? "image/png", width: meta?.width ?? 0, height: meta?.height ?? 0, calls };
      }
      if (res.status === 429) {
        calls.push({ ...base, outcome: "rate_limited", errorCode: "429", durationMs });
        throw new ProviderError("rate_limited", "이미지 제공자의 요청 한도에 걸렸습니다. 잠시 후 저장된 이미지 작업을 재개하세요.", calls);
      }
      if (res.status >= 500 && attempt < MAX_5XX_RETRIES) {
        calls.push({ ...base, outcome: "provider_error", errorCode: String(res.status), durationMs });
        await new Promise((r) => setTimeout(r, (this.opts.backoffMs ?? 1000) * 2 ** attempt));
        continue;
      }
      calls.push({ ...base, outcome: "provider_error", errorCode: res.status === 401 || res.status === 403 ? "unauthorized" : String(res.status), durationMs });
      throw new ProviderError("failed", res.status === 401 || res.status === 403 ? auth.kind === "vertex" ? "이미지 제공자 인증에 실패했습니다. Vertex 자격 증명과 프로젝트 권한을 확인하세요." : "이미지 제공자 인증에 실패했습니다. API 키를 확인하세요." : "이미지 제공자가 요청을 거부했습니다.", calls);
    }
  }
}
