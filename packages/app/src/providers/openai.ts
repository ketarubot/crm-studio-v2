import { sha256Hex } from "@crm/domain";
import { ProviderError, type AiCallRecord, type TextModel, type TextRequest } from "../ports.js";

export interface OpenAiTextOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** 5xx 재시도 대기(ms). 테스트에서 0으로 */
  backoffMs?: number;
  /** 일시적 용량 부족 재시도 대기 상한(ms) */
  maxCapacityWaitMs?: number;
}

const MAX_5XX_RETRIES = 4;
const MAX_CAPACITY_RETRIES = 3;

/**
 * OpenAI Responses API(구조화 출력) 텍스트 어댑터.
 * - 429 할당량 초과(insufficient_quota): 즉시 멈춤
 * - 429 일시적 용량 부족: 최대 3회(대기 60초 이하) 재시도 후 rate_limited
 * - 5xx: 지수 백오프로 최대 4회 재시도
 * - 원본 오류 문자열은 저장·전달하지 않고 짧은 코드만 남깁니다(원칙 6).
 */
export class OpenAiTextModel implements TextModel {
  readonly provider = "openai";
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: OpenAiTextOptions) {
    this.doFetch = opts.fetch ?? fetch;
  }

  get model() {
    return this.opts.model;
  }

  async generateJson(req: TextRequest): Promise<{ data: unknown; calls: AiCallRecord[] }> {
    const imageHashes = (req.images ?? []).map((i) => sha256Hex(i.data));
    const promptSha256 = sha256Hex(JSON.stringify([this.opts.model, req.system, req.user, req.schemaName, imageHashes]));
    const userContent = req.images?.length
      ? [
          { type: "input_text", text: req.user },
          ...req.images.map((i) => ({ type: "input_image", image_url: `data:${i.mime};base64,${Buffer.from(i.data).toString("base64")}` })),
        ]
      : req.user;
    const calls: AiCallRecord[] = [];
    const base = { purpose: req.purpose, provider: this.provider, model: this.opts.model, promptSha256, attempt: req.attempt ?? null };
    const body = JSON.stringify({
      model: this.opts.model,
      input: [
        { role: "system", content: req.system },
        { role: "user", content: userContent },
      ],
      text: { format: { type: "json_schema", name: req.schemaName, schema: req.schema, strict: true } },
    });

    let serverRetries = 0;
    let capacityRetries = 0;
    for (;;) {
      const started = Date.now();
      let res: Response;
      try {
        res = await this.doFetch(`${this.opts.baseUrl}/responses`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.opts.apiKey}`, "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 120_000),
        });
      } catch (err) {
        const timeout = (err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError";
        calls.push({ ...base, outcome: timeout ? "timeout" : "provider_error", errorCode: timeout ? "timeout" : "network", durationMs: Date.now() - started });
        throw new ProviderError("failed", timeout ? "AI 제공자 응답 시간이 초과되었습니다." : "AI 제공자에 연결할 수 없습니다.", calls);
      }
      const durationMs = Date.now() - started;
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;

      if (res.ok) {
        const usage = (json?.usage ?? null) as Record<string, unknown> | null;
        const responseId = typeof json?.id === "string" ? json.id : null;
        const text = extractText(json);
        try {
          const data = JSON.parse(text ?? "");
          // 재시도 중 실패한 호출까지 함께 돌려줍니다(4.7)
          return { data, calls: [...calls, { ...base, responseId, usage, outcome: "ok", durationMs }] };
        } catch {
          // 과금됐지만 형식이 틀린 응답: 검증 실패로 기록
          calls.push({ ...base, responseId, usage, outcome: "invalid", errorCode: "json_parse", durationMs });
          throw new ProviderError("failed", "AI 응답 형식이 올바르지 않습니다.", calls);
        }
      }

      const code = errorCode(json);
      if (res.status === 429) {
        if (code === "insufficient_quota") {
          calls.push({ ...base, outcome: "rate_limited", errorCode: "insufficient_quota", durationMs });
          throw new ProviderError("rate_limited", "AI 제공자 할당량을 초과했습니다. 할당량을 확인한 뒤 저장된 작업을 재개하세요.", calls);
        }
        calls.push({ ...base, outcome: "rate_limited", errorCode: "429", durationMs });
        if (capacityRetries < MAX_CAPACITY_RETRIES) {
          const wait = Math.min(retryAfterMs(res) ?? 2000 * 2 ** capacityRetries, this.opts.maxCapacityWaitMs ?? 60_000);
          capacityRetries++;
          await sleep(this.opts.backoffMs === 0 ? 0 : wait);
          continue;
        }
        throw new ProviderError("rate_limited", "AI 제공자의 요청 한도에 걸렸습니다. 잠시 후 저장된 작업을 재개하세요.", calls);
      }
      if (res.status >= 500) {
        calls.push({ ...base, outcome: "provider_error", errorCode: String(res.status), durationMs });
        if (serverRetries < MAX_5XX_RETRIES) {
          await sleep((this.opts.backoffMs ?? 1000) * 2 ** serverRetries);
          serverRetries++;
          continue;
        }
        throw new ProviderError("failed", "AI 제공자 서버 오류가 계속되어 중단했습니다.", calls);
      }
      calls.push({ ...base, outcome: "provider_error", errorCode: res.status === 401 ? "unauthorized" : String(res.status), durationMs });
      throw new ProviderError("failed", res.status === 401 ? "AI 제공자 인증에 실패했습니다. API 키를 확인하세요." : "AI 제공자가 요청을 거부했습니다.", calls);
    }
  }
}

function extractText(json: Record<string, unknown> | null): string | null {
  if (!json) return null;
  if (typeof json.output_text === "string") return json.output_text;
  const output = json.output as { content?: { type?: string; text?: string }[] }[] | undefined;
  for (const item of output ?? []) for (const c of item.content ?? []) if (c.type === "output_text" && typeof c.text === "string") return c.text;
  return null;
}

function errorCode(json: Record<string, unknown> | null): string | null {
  const e = json?.error as { code?: unknown; type?: unknown } | undefined;
  return typeof e?.code === "string" ? e.code : typeof e?.type === "string" ? e.type : null;
}

function retryAfterMs(res: Response): number | null {
  const v = Number(res.headers.get("retry-after"));
  return Number.isFinite(v) && v > 0 ? v * 1000 : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * OpenAI 임베딩 어댑터(F-14). 묶음 하나가 과금 호출 1건입니다.
 * 429는 rate_limited, 그 밖의 실패는 failed(재시도 없이 그대로 보여 줌).
 */
export class OpenAiEmbedder {
  readonly provider = "openai";
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: { apiKey: string; baseUrl: string; model: string; fetch?: typeof fetch; timeoutMs?: number }) {
    this.doFetch = opts.fetch ?? fetch;
  }

  get model() {
    return this.opts.model;
  }

  async embed(texts: string[], purpose: string): Promise<{ vectors: number[][]; calls: AiCallRecord[] }> {
    const promptSha256 = sha256Hex(JSON.stringify([this.opts.model, texts]));
    const base = { purpose, provider: this.provider, model: this.opts.model, promptSha256, attempt: { batch_size: texts.length } };
    const started = Date.now();
    let res: Response;
    try {
      res = await this.doFetch(`${this.opts.baseUrl}/embeddings`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.opts.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: this.opts.model, input: texts }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000),
      });
    } catch (err) {
      const timeout = (err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError";
      throw new ProviderError("failed", timeout ? "AI 제공자 응답 시간이 초과되었습니다." : "AI 제공자에 연결할 수 없습니다.", [
        { ...base, outcome: timeout ? "timeout" : "provider_error", errorCode: timeout ? "timeout" : "network", durationMs: Date.now() - started },
      ]);
    }
    const durationMs = Date.now() - started;
    const json = (await res.json().catch(() => null)) as { data?: { index: number; embedding: number[] }[]; usage?: Record<string, unknown> } | null;
    if (res.ok) {
      const data = [...(json?.data ?? [])].sort((a, b) => a.index - b.index).map((d) => d.embedding);
      if (data.length !== texts.length || data.some((v) => !Array.isArray(v) || !v.length)) {
        throw new ProviderError("failed", "AI 응답 형식이 올바르지 않습니다.", [{ ...base, usage: json?.usage ?? null, outcome: "invalid", errorCode: "embedding_shape", durationMs }]);
      }
      return { vectors: data, calls: [{ ...base, usage: json?.usage ?? null, outcome: "ok", durationMs }] };
    }
    if (res.status === 429) {
      throw new ProviderError("rate_limited", "AI 제공자의 요청 한도에 걸렸습니다. 잠시 후 저장된 작업을 재개하세요.", [{ ...base, outcome: "rate_limited", errorCode: "429", durationMs }]);
    }
    throw new ProviderError("failed", res.status === 401 ? "AI 제공자 인증에 실패했습니다. API 키를 확인하세요." : "AI 제공자가 요청을 거부했습니다.", [
      { ...base, outcome: "provider_error", errorCode: res.status === 401 ? "unauthorized" : String(res.status), durationMs },
    ]);
  }
}
