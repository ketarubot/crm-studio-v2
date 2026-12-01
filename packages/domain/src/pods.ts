import { z } from "zod";
import { canonicalHash } from "./hash.js";
import { MAX_CANDIDATES } from "./stages.js";
import { textLength } from "./locale.js";

const slotId = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "슬롯 id는 영문 소문자로 시작하는 40자 이하여야 합니다.");

export const ImageSlotSchema = z.object({
  id: slotId,
  aspect_ratio: z.string().regex(/^\d{1,2}:\d{1,2}$/, "이미지 비율은 4:3 같은 형식이어야 합니다."),
  min_width_px: z.number().int().positive().max(4000).optional(),
  purpose: z.enum(["product", "scene", "graphic"]),
});

export const CopySlotSchema = z.object({
  id: slotId,
  role: z.enum(["eyebrow", "headline", "body", "cta", "price", "spec", "legal"]),
  source_text: z.string().max(4000, "원문은 4000자 이하여야 합니다."),
  max_length: z.number().int().positive().max(4000).optional(),
});

export const PodTemplateSchema = z.object({
  id: z.string().regex(/^pod_[a-z0-9_]{1,40}$/, "POD id는 pod_로 시작해야 합니다."),
  label: z.string().trim().min(1, "POD 이름을 입력하세요.").max(80, "POD 이름은 80자 이하여야 합니다."),
  type: z.enum(["hero", "product_single", "product_grid", "benefit_cards", "text", "legal", "custom"]),
  role_tags: z.array(z.string().trim().min(1).max(20)).max(10).default([]),
  locked_position: z.boolean().default(false),
  email_unsupported: z.boolean().default(false),
  image_slots: z.array(ImageSlotSchema).max(20).default([]),
  copy_slots: z.array(CopySlotSchema).max(40).default([]),
  /** 연결된 제품 키(프로젝트 안에서 쓰는 products[].key) */
  products: z.array(z.string()).max(20).default([]),
  /** 조립을 처음 만들 때 쓸 배치(R-12). 예제·프리셋이 채웁니다. */
  layout_hint: z.enum(["text_top", "image_top", "image_left", "image_right", "cards_2", "cards_3", "overlay"]).optional(),
  /** 오버레이 배치를 쓸 경우 카피 자리(R-08). 이미지 프롬프트에 반영되므로 POD 구조에 둡니다. */
  overlay_hint: z
    .object({ v: z.enum(["top", "middle", "bottom"]), h: z.enum(["left", "center", "right"]) })
    .optional(),
  repeat: z
    .object({
      count: z.number().int().min(1).max(50),
      item: z.object({
        image_slots: z.array(ImageSlotSchema).max(10).default([]),
        copy_slots: z.array(CopySlotSchema).max(20).default([]),
      }),
      /** 카드마다 다른 원문: item_sources[i][slot_id] */
      item_sources: z.array(z.record(z.string(), z.string().max(4000))).optional(),
    })
    .optional(),
});
export type PodTemplate = z.infer<typeof PodTemplateSchema>;

export interface FlatSlot {
  slot_key: string;
  pod_id: string;
  item_index: number;
  slot_id: string;
  kind: "image" | "copy";
  role?: string;
  purpose?: string;
  aspect_ratio?: string;
  source_text?: string;
  max_length?: number;
  product_keys: string[];
}

export function slotKey(podId: string, itemIndex: number, slotIdValue: string): string {
  return `${podId}/${itemIndex}/${slotIdValue}`;
}

export function parseSlotKey(key: string): { podId: string; itemIndex: number; slotId: string } | null {
  const m = /^(pod_[a-z0-9_]+)\/(\d+)\/([a-z][a-z0-9_]*)$/.exec(key);
  if (!m) return null;
  return { podId: m[1]!, itemIndex: Number(m[2]), slotId: m[3]! };
}

export class PodStructureError extends Error {}

/** POD 구조 검증. 문제가 있으면 한국어 메시지로 PodStructureError를 던집니다. */
export function validatePodStructure(pods: PodTemplate[], productKeys: string[]): void {
  if (pods.length < 1) throw new PodStructureError("POD가 1개 이상 있어야 합니다.");
  const ids = new Set<string>();
  for (const pod of pods) {
    if (ids.has(pod.id)) throw new PodStructureError(`POD id가 중복되었습니다: ${pod.id}`);
    ids.add(pod.id);
    const slotIds = [
      ...pod.image_slots.map((s) => s.id),
      ...pod.copy_slots.map((s) => s.id),
      ...(pod.repeat ? [...pod.repeat.item.image_slots.map((s) => s.id), ...pod.repeat.item.copy_slots.map((s) => s.id)] : []),
    ];
    if (slotIds.length === 0) throw new PodStructureError(`슬롯이 하나도 없는 POD는 허용하지 않습니다: ${pod.label}`);
    if (new Set(slotIds).size !== slotIds.length) throw new PodStructureError(`POD 안에서 슬롯 id가 중복되었습니다: ${pod.label}`);
    for (const key of pod.products) {
      if (!productKeys.includes(key)) throw new PodStructureError(`POD에 없는 제품이 연결되었습니다: ${pod.label}`);
    }
  }
}

/**
 * 카피 슬롯 최대 길이 기본값: 원문 길이의 1.3배, 최소 원문 + 4자(사용자 결정 2026-12-01, 00 문서의 "원문 길이"에서 바꿈).
 * 원문 길이 그대로면 짧은 칸(CTA 4자 등)은 원문을 베끼는 것 말고는 쓸 수 없어 후보가 서로 같아졌습니다.
 * 슬롯에 직접 정한 max_length가 있으면 그 값을 씁니다.
 */
export function defaultMaxLength(sourceLength: number): number {
  return Math.max(1, Math.ceil(sourceLength * 1.3), sourceLength + 4);
}

/** 반복 카드를 펼쳐 슬롯 주소가 붙은 평면 목록을 만듭니다(A6). */
export function flattenSlots(pods: PodTemplate[], locale: string): FlatSlot[] {
  const out: FlatSlot[] = [];
  for (const pod of pods) {
    const base = { pod_id: pod.id, product_keys: [...pod.products] };
    const pushCopy = (s: z.infer<typeof CopySlotSchema>, itemIndex: number, source: string) =>
      out.push({
        ...base,
        slot_key: slotKey(pod.id, itemIndex, s.id),
        item_index: itemIndex,
        slot_id: s.id,
        kind: "copy",
        role: s.role,
        source_text: source,
        max_length: s.max_length ?? defaultMaxLength(textLength(source, locale)),
      });
    const pushImage = (s: z.infer<typeof ImageSlotSchema>, itemIndex: number) =>
      out.push({
        ...base,
        slot_key: slotKey(pod.id, itemIndex, s.id),
        item_index: itemIndex,
        slot_id: s.id,
        kind: "image",
        purpose: s.purpose,
        aspect_ratio: s.aspect_ratio,
      });
    pod.image_slots.forEach((s) => pushImage(s, 0));
    pod.copy_slots.forEach((s) => pushCopy(s, 0, s.source_text));
    if (pod.repeat) {
      for (let i = 0; i < pod.repeat.count; i++) {
        pod.repeat.item.image_slots.forEach((s) => pushImage(s, i));
        pod.repeat.item.copy_slots.forEach((s) => pushCopy(s, i, pod.repeat!.item_sources?.[i]?.[s.id] ?? s.source_text));
      }
    }
  }
  return out;
}

export function podContentHash(pods: PodTemplate[]): string {
  return canonicalHash(pods);
}

function factorial(n: number): number {
  let r = 1;
  for (let i = 2; i <= n; i++) {
    r *= i;
    if (r > 1e9) return r; // 충분히 크면 더 셀 필요 없음
  }
  return r;
}

/** 위치 고정을 반영한 가능한 순서 수(R-01). 고정 POD는 자기 자리에 머뭅니다. */
export function possibleOrderCount(pods: Pick<PodTemplate, "locked_position">[]): number {
  const free = pods.filter((p) => !p.locked_position).length;
  return factorial(free);
}

/** 순서 단계를 건너뛰는가: 고를 수 있는 순서가 1개 이하(POD 1개 포함) */
export function isOrderStageSkipped(pods: Pick<PodTemplate, "locked_position">[]): boolean {
  return possibleOrderCount(pods) <= 1;
}

/** 단계별 후보 수. 순서 단계는 가능한 순서 수가 3보다 적으면 줄입니다. */
export function candidateCount(stage: "order" | "copy" | "image", pods: Pick<PodTemplate, "locked_position">[]): number {
  if (stage === "order") return Math.min(MAX_CANDIDATES, possibleOrderCount(pods));
  return MAX_CANDIDATES;
}

/** 원래 순서(고정 위치 포함) */
export function defaultOrder(pods: Pick<PodTemplate, "id">[]): string[] {
  return pods.map((p) => p.id);
}

/** order 후보 검증: 모든 POD를 정확히 1번, 고정 POD는 제자리 */
export function validateOrder(order: string[], pods: Pick<PodTemplate, "id" | "locked_position">[]): string | null {
  if (order.length !== pods.length) return "모든 POD를 정확히 한 번씩 포함해야 합니다.";
  const ids = new Set(pods.map((p) => p.id));
  if (new Set(order).size !== order.length || !order.every((id) => ids.has(id))) return "모든 POD를 정확히 한 번씩 포함해야 합니다.";
  for (let i = 0; i < pods.length; i++) {
    const pod = pods[i]!;
    if (pod.locked_position && order[i] !== pod.id) return `위치가 고정된 POD가 제자리에 있지 않습니다: ${pod.id}`;
  }
  return null;
}
