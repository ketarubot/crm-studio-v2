import type { CandidateFeedback, DiversityReport, FlatSlot, PodTemplate, Stage } from "@crm/domain";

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
    /** invalid: 검증을 통과하지 못함(message는 그대로 보여 줘도 되는 검증된 문장) */
    readonly kind: "rate_limited" | "failed" | "not_configured" | "invalid",
    message: string,
    readonly calls: AiCallRecord[] = [],
  ) {
    super(message);
  }
}

export interface TextRequest {
  purpose: string;
  system: string;
  user: string;
  schemaName: string;
  schema: Record<string, unknown>;
  attempt?: Record<string, unknown> | null;
  /** 비전 입력(첨부 순서대로). 텍스트 모델에는 넣지 않습니다. */
  images?: { mime: string; data: Uint8Array }[];
}

/** 구조화 출력 텍스트 모델(텍스트·비전 공통 인터페이스는 6단계에서 비전을 더함) */
export interface TextModel {
  readonly provider: string;
  readonly model: string;
  /** 성공하면 data와, 재시도 중 실패한 호출을 포함한 모든 호출 기록. 실패하면 ProviderError(calls 포함) */
  generateJson(req: TextRequest): Promise<{ data: unknown; calls: AiCallRecord[] }>;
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
  products: { key: string; name: string; category: string }[];
  /** 후보 자리(position)별 이전 후보와 최신 리뷰 */
  feedback: Record<number, CandidateFeedback>;
  /** 전체 reject 패턴 */
  rejectPatterns: string[];
  reviewerFeedback: string | null;
  /** 과거 승인 예시(F-14): 예시를 넣을 자리와 프롬프트 구간 */
  rag?: { positions: number[]; section: string } | null;
}

export interface GenerationReport {
  diversity: DiversityReport;
  rounds: number;
  callCount: number;
}

/** 임베딩 모델(F-14). 묶음 하나 = 과금 호출 1건 */
export interface Embedder {
  readonly provider: string;
  readonly model: string;
  embed(texts: string[], purpose: string): Promise<{ vectors: number[][]; calls: AiCallRecord[] }>;
}

/** 단계 후보 생성기(4단계에서 실제 텍스트 제공자 어댑터로 구현) */
export interface CandidateGenerator {
  generate(input: CandidateGeneratorInput): Promise<{ variants: GeneratedVariant[]; calls: AiCallRecord[]; report?: GenerationReport }>;
}

export interface ImageRenderInput {
  slotKey: string;
  aspectRatio: string;
  prompt: string;
  /** 레퍼런스 이미지(첨부 순서 = 프롬프트의 참고 이미지 번호) */
  references?: { mime: string; data: Uint8Array }[];
}

/** 이미지 렌더러(6단계에서 실제 이미지 제공자 어댑터로 구현) */
export interface ImageRenderer {
  /** 성공하면 이미지와, 재시도 중 실패한 호출을 포함한 모든 호출 기록. 실패하면 ProviderError(calls 포함) */
  render(input: ImageRenderInput): Promise<{ bytes: Uint8Array; mime: string; width: number; height: number; calls: AiCallRecord[] }>;
  /** 레퍼런스 이미지를 받을 수 있는지(F-21) */
  readonly acceptsReferences: boolean;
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
  acceptsReferences: true,
  async render() {
    throw new ProviderError("not_configured", "AI 제공자가 설정되지 않았습니다.");
  },
};

/** HTML을 헤드리스 브라우저로 그려 PNG로 만듭니다(자유 배치 POD, 가독성 의미 검사용 캡처) */
export interface PodRasterizer {
  rasterize(html: string, width: number, scale: number): Promise<{ png: Uint8Array; width: number; height: number }>;
}

/** 수집기가 요청마다 묻는 허용 판단(R-03). 거절하면 요청을 막습니다. */
export interface CaptureGuard {
  /** 최상위 문서 이동(첫 주소·리디렉션 후 최종 주소): 허용 도메인·금지 경로·robots.txt */
  allowNavigation(url: string): Promise<boolean>;
  /** 하위 요청(스크립트·이미지 등): 같은 사이트 도메인의 공용 주소인지 */
  allowRequest(url: string): Promise<boolean>;
}

export interface PageCaptureResult {
  capture: import("@crm/domain").PageCapture;
  /** 섹션 번호 → 캡처(JPEG) */
  screenshots: Map<number, Uint8Array>;
}

/** 헤드리스 브라우저 페이지 수집(R-03). 렌더링하고 끝까지 스크롤한 뒤 섹션별 DOM 요약과 캡처를 돌려줍니다. */
export interface PageCapturer {
  capture(url: string, guard: CaptureGuard, opts: { userAgent: string }): Promise<PageCaptureResult>;
}
