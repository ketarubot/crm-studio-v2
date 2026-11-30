import { GoogleTokenSource } from "./google-auth.js";
import type { GeminiAuth } from "./gemini.js";
/**
 * 작업별 모델 설정을 한 곳에서 관리합니다(11장 #2).
 * 제공자 배정: 텍스트·비전은 OpenAI, 이미지는 Gemini/Vertex(Q5 유지).
 * 모델 이름은 환경 변수로만 정합니다. 값이 없으면 그 작업은 "제공자 미설정"으로 실패합니다(몰래 다른 모델로 대체하지 않음).
 */
export type ModelTask = "text" | "vision" | "score" | "translate" | "translate_verify" | "embedding";

export interface ProviderConfig {
  openai: { apiKey: string; baseUrl: string } | null;
  models: Partial<Record<ModelTask, string>>;
  /** 이미지 생성(Gemini API 키 또는 Vertex AI). GEMINI_AUTH_MODE=vertex면 Vertex */
  gemini: ({ mode: "api_key"; apiKey: string } | { mode: "vertex"; project: string; location: string; credentialsFile: string }) & { model: string } | null;
}

const MODEL_ENV: Record<ModelTask, string> = {
  text: "OPENAI_TEXT_MODEL",
  vision: "OPENAI_VISION_MODEL",
  score: "OPENAI_SCORE_MODEL",
  translate: "OPENAI_TRANSLATE_MODEL",
  translate_verify: "OPENAI_TRANSLATE_VERIFY_MODEL",
  embedding: "OPENAI_EMBEDDING_MODEL",
};

const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

export function providerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  const models: ProviderConfig["models"] = {};
  for (const [task, key] of Object.entries(MODEL_ENV) as [ModelTask, string][]) {
    const v = env[key]?.trim();
    if (!v) continue;
    if (!MODEL_NAME_RE.test(v)) throw new Error(`${key} 형식이 올바르지 않습니다.`);
    models[task] = v;
  }
  const apiKey = env.OPENAI_API_KEY?.trim();
  const baseUrl = (env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  const gKey = env.GEMINI_API_KEY?.trim();
  const gModel = env.GEMINI_IMAGE_MODEL?.trim();
  if (gModel && !MODEL_NAME_RE.test(gModel)) throw new Error("GEMINI_IMAGE_MODEL 형식이 올바르지 않습니다.");
  let gemini: ProviderConfig["gemini"] = null;
  if (env.GEMINI_AUTH_MODE?.trim() === "vertex") {
    const project = env.GOOGLE_CLOUD_PROJECT?.trim() ?? "";
    const location = env.GOOGLE_CLOUD_LOCATION?.trim() || "global";
    const credentialsFile = env.GOOGLE_APPLICATION_CREDENTIALS?.trim() ?? "";
    // F-46: 클라우드 프로젝트 id·리전 형식 검증
    if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw new Error("GOOGLE_CLOUD_PROJECT 형식이 올바르지 않습니다.");
    if (!/^(global|[a-z]+-[a-z]+\d+)$/.test(location)) throw new Error("GOOGLE_CLOUD_LOCATION 형식이 올바르지 않습니다.");
    if (gModel && credentialsFile) gemini = { mode: "vertex", project, location, credentialsFile, model: gModel };
  } else if (gKey && gModel) gemini = { mode: "api_key", apiKey: gKey, model: gModel };
  return { openai: apiKey ? { apiKey, baseUrl } : null, models, gemini };
}

/**
 * 작업별 모델 이름: 지정하지 않으면 같은 제공자의 다른 작업 모델을 씁니다(명시한 대체 순서, 제공자는 바꾸지 않음).
 * 번역 검증은 가능하면 번역과 다른 모델(R-15).
 */
export function modelFor(cfg: ProviderConfig, task: ModelTask): string | null {
  const order: Record<ModelTask, ModelTask[]> = {
    text: ["text"],
    vision: ["vision"],
    score: ["score", "vision", "text"],
    translate: ["translate", "text"],
    translate_verify: ["translate_verify", "vision", "text"],
    embedding: ["embedding"],
  };
  for (const t of order[task]) if (cfg.models[t]) return cfg.models[t]!;
  return null;
}

/** 화면에 보낼 설정 여부(값은 보내지 않음) */
export function providerStatus(cfg: ProviderConfig) {
  const has = (t: ModelTask) => !!cfg.openai && !!cfg.models[t];
  return { text: has("text"), vision: has("vision"), image: !!cfg.gemini, embedding: has("embedding") };
}

/** 설정으로 이미지 렌더러 인증을 만듭니다(Vertex 토큰은 메모리에만 캐시). */
export function geminiAuthFrom(g: NonNullable<ProviderConfig["gemini"]>): GeminiAuth {
  return g.mode === "vertex"
    ? { kind: "vertex", project: g.project, location: g.location, tokens: GoogleTokenSource.fromFile(g.credentialsFile) }
    : { kind: "api_key", apiKey: g.apiKey };
}
