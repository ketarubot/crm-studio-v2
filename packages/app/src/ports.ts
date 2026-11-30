import type { FlatSlot, PodTemplate, Stage } from "@crm/domain";

/** 과금된 AI 호출 1건의 기록(성공·검증 실패·제공자 오류 모두) */
export interface AiCallRecord {
  purpose: string;
  provider: string;
  model: string;
  promptSha256: string;
  responseId?: string | null;
  usage?: Record<string, unknown> | null;
  outcome: "ok" | "invalid" | "rate_limited" | "provider_error" | "timeout";
  /** 검증된 짧은 코드만. 원본 오류 문자열 금지 */
  errorCode?: string | null;
  durationMs?: number | null;
  attempt?: Record<string, unknown> | null;
}

/** 제공자 호출 실패. message는 사용자에게 보여 줄 검증된 문장 */
export class ProviderError extends Error {
  constructor(
    readonly kind: "rate_limited" | "failed" | "not_configured",
    message: string,
    readonly calls: AiCallRecord[] = [],
  ) {
    super(message);
  }
}

export interface GeneratedVariant {
  title: string;
  strategy: string;
  reason: string;
  payload: Record<string, unknown>;
}

export interface CandidateGeneratorInput {
  stage: Stage;
  candidateCount: number;
  baseLocale: string;
  brief: Record<string, unknown>;
  pods: PodTemplate[];
  slots: FlatSlot[];
  /** 앞 단계에서 선택된 후보 내용 */
  selected: Partial<Record<Stage, Record<string, unknown>>>;
  context: Record<string, unknown>;
}

/** 단계 후보 생성기(4단계에서 실제 텍스트 제공자 어댑터로 구현) */
export interface CandidateGenerator {
  generate(input: CandidateGeneratorInput): Promise<{ variants: GeneratedVariant[]; calls: AiCallRecord[] }>;
}

export interface ImageRenderInput {
  slotKey: string;
  aspectRatio: string;
  prompt: string;
}

/** 이미지 렌더러(6단계에서 실제 이미지 제공자 어댑터로 구현) */
export interface ImageRenderer {
  render(input: ImageRenderInput): Promise<{ bytes: Uint8Array; mime: string; width: number; height: number; call: AiCallRecord }>;
}

/** 해시 주소 파일 저장소 */
export interface BlobStore {
  put(bytes: Uint8Array): Promise<{ sha256: string; storageKey: string; size: number }>;
  get(storageKey: string): Promise<Uint8Array>;
}

/** 제공자가 아직 연결되지 않았을 때 쓰는 기본값. 몰래 대체하지 않고 실패를 그대로 알립니다(원칙 5). */
export const unconfiguredGenerator: CandidateGenerator = {
  async generate() {
    throw new ProviderError("not_configured", "AI 제공자가 설정되지 않았습니다.");
  },
};
export const unconfiguredRenderer: ImageRenderer = {
  async render() {
    throw new ProviderError("not_configured", "AI 제공자가 설정되지 않았습니다.");
  },
};
