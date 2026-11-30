import { canonicalHash } from "./hash.js";
import { type Stage, stagesBefore } from "./stages.js";

/** [ref_id, sha256] 또는 [ref_id, sha256, role] */
export type ReferenceKey = [string, string] | [string, string, string];

/** 단계 지문 입력(§3). 제품 입력은 넣지 않습니다(A1: 제품 변경은 렌더 지문만 바꿈). */
export interface StageFingerprintInput {
  briefHash: string;
  podContentHash: string;
  imageMode: string;
  /** 원문·베이스 언어(바뀌면 모든 단계 지문이 바뀜) */
  sourceLocale: string;
  baseLocale: string;
  /** 단계별 현재 선택의 후보 내용 해시 */
  selectionHashes: Partial<Record<Stage, string>>;
  /** pod_id → 활성 POD 연출 레퍼런스 키 */
  podStyleRefKeys: Record<string, ReferenceKey[]>;
}

function sortedRefKeys(keys: Record<string, ReferenceKey[]>): Record<string, ReferenceKey[]> {
  const out: Record<string, ReferenceKey[]> = {};
  for (const [podId, list] of Object.entries(keys)) {
    if (list.length === 0) continue;
    out[podId] = [...list].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }
  return out;
}

/**
 * 단계 지문. 앞 단계 선택이 없으면 null(지문을 만들 수 없음 = 앞 단계 선택 필요).
 */
export function stageFingerprint(stage: Stage, input: StageFingerprintInput): string | null {
  const prev: Partial<Record<Stage, string>> = {};
  for (const s of stagesBefore(stage)) {
    const h = input.selectionHashes[s];
    if (!h) return null;
    prev[s] = h;
  }
  return canonicalHash({
    v: 1,
    stage,
    brief: input.briefHash,
    pods: input.podContentHash,
    locales: [input.sourceLocale, input.baseLocale],
    prev,
    ...(stage === "image" ? { imageMode: input.imageMode, podStyleRefs: sortedRefKeys(input.podStyleRefKeys) } : {}),
  });
}

export interface RenderFingerprintInput {
  /** 그 슬롯의 {prompt, scene_spec} 해시 */
  slotSpecHash: string;
  /** POD에 연결된 제품들의 레퍼런스 키 해시와 확정 특징 값 해시 */
  products: { productId: string; referencesKeyHash: string; featuresValuesHash: string | null }[];
  podStyleRefKeys: ReferenceKey[];
  regenerationReason?: string | null;
}

/** 이미지 1장 단위 렌더 지문(§3). */
export function renderFingerprint(input: RenderFingerprintInput): string {
  return canonicalHash({
    v: 1,
    spec: input.slotSpecHash,
    products: [...input.products].sort((a, b) => (a.productId < b.productId ? -1 : 1)),
    podStyleRefs: [...input.podStyleRefKeys].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    reason: input.regenerationReason ?? null,
  });
}

export function referencesKeyHash(keys: ReferenceKey[]): string {
  return canonicalHash([...keys].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
}
