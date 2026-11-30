/**
 * 다양성 검사와 순서 탐색(F-12). 유사도는 낮을수록 다릅니다.
 */
import type { FlatSlot, PodTemplate } from "./pods.js";
import { possibleOrderCount } from "./pods.js";

export const DIVERSITY_THRESHOLD = { order: 0.7, copy: 0.65, image: 0.65 } as const;

// ───────── 문자열 유사도 ─────────

/** Python difflib.SequenceMatcher.ratio()와 같은 Ratcliff/Obershelp 유사도(자동 정크 휴리스틱 없음) */
export function sequenceRatio(a: string, b: string): number {
  if (!a.length && !b.length) return 1;
  const matches = (alo: number, ahi: number, blo: number, bhi: number): number => {
    let bestI = alo;
    let bestJ = blo;
    let bestSize = 0;
    let prev = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const cur = new Map<number, number>();
      for (let j = blo; j < bhi; j++) {
        if (a[i] !== b[j]) continue;
        const k = (prev.get(j - 1) ?? 0) + 1;
        cur.set(j, k);
        if (k > bestSize) {
          bestI = i - k + 1;
          bestJ = j - k + 1;
          bestSize = k;
        }
      }
      prev = cur;
    }
    if (!bestSize) return 0;
    return bestSize + matches(alo, bestI, blo, bestJ) + matches(bestI + bestSize, ahi, bestJ + bestSize, bhi);
  };
  return (2 * matches(0, a.length, 0, b.length)) / (a.length + b.length);
}

/** 공백을 뺀 글자 2-gram 집합의 Jaccard 유사도(한국어·영어 공통) */
export function bigramJaccard(a: string, b: string): number {
  const grams = (s: string) => {
    const t = s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
    const out = new Set<string>();
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
    if (t.length === 1) out.add(t);
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

// ───────── 단계별 유사도 ─────────

/** 순서: POD 쌍의 상대 순서 일치율 */
export function orderSimilarity(a: string[], b: string[]): number {
  const posB = new Map(b.map((id, i) => [id, i]));
  let same = 0;
  let total = 0;
  for (let i = 0; i < a.length; i++)
    for (let j = i + 1; j < a.length; j++) {
      total++;
      if ((posB.get(a[i]!)! < posB.get(a[j]!)!) === true) same++;
    }
  return total ? same / total : 1;
}

/** 카피: POD별 0.55×헤드라인 SequenceMatcher + 0.45×나머지 2-gram Jaccard, POD 평균 */
export function copySimilarity(a: Record<string, string>, b: Record<string, string>, slots: FlatSlot[]): number {
  const pods = [...new Set(slots.filter((s) => s.kind === "copy").map((s) => s.pod_id))];
  const scores: number[] = [];
  for (const pod of pods) {
    const ps = slots.filter((s) => s.pod_id === pod && s.kind === "copy" && s.slot_key in a && s.slot_key in b);
    if (!ps.length) continue;
    const head = ps.filter((s) => s.role === "headline");
    const rest = ps.filter((s) => s.role !== "headline");
    const join = (rec: Record<string, string>, list: FlatSlot[]) => list.map((s) => rec[s.slot_key]).join(" ");
    const h = head.length ? sequenceRatio(join(a, head), join(b, head)) : null;
    const r = rest.length ? bigramJaccard(join(a, rest), join(b, rest)) : null;
    scores.push(h !== null && r !== null ? 0.55 * h + 0.45 * r : (h ?? r)!);
  }
  return scores.length ? scores.reduce((x, y) => x + y, 0) / scores.length : 0;
}

/** 이미지: 슬롯별 프롬프트 2-gram Jaccard 평균 */
export function imageSimilarity(a: Record<string, string>, b: Record<string, string>): number {
  const keys = Object.keys(a).filter((k) => k in b);
  if (!keys.length) return 0;
  return keys.reduce((n, k) => n + bigramJaccard(a[k]!, b[k]!), 0) / keys.length;
}

export interface DiversityReport {
  metric: string;
  threshold: number;
  pairs: { a: number; b: number; similarity: number }[];
  max_similarity: number;
  passed: boolean;
  constraint_limited: boolean;
  note: string | null;
}

/** 후보 쌍의 유사도를 계산해 리포트를 만듭니다. */
export function diversityReport(
  stage: "order" | "copy" | "image",
  items: unknown[],
  ctx: { slots: FlatSlot[]; pods: Pick<PodTemplate, "locked_position">[]; relaxedThreshold?: number },
): DiversityReport {
  const metric = { order: "POD 쌍 상대 순서 일치율", copy: "0.55×헤드라인 SequenceMatcher + 0.45×본문 2-gram Jaccard", image: "프롬프트 2-gram Jaccard" }[stage];
  if (stage === "order" && possibleOrderCount(ctx.pods) < 3) {
    return { metric, threshold: DIVERSITY_THRESHOLD.order, pairs: [], max_similarity: 0, passed: true, constraint_limited: true, note: "가능한 순서가 3가지보다 적어 다양성 검사를 생략했습니다." };
  }
  const sim = (x: unknown, y: unknown) =>
    stage === "order"
      ? orderSimilarity(x as string[], y as string[])
      : stage === "copy"
        ? copySimilarity(x as Record<string, string>, y as Record<string, string>, ctx.slots)
        : imageSimilarity(x as Record<string, string>, y as Record<string, string>);
  const pairs: DiversityReport["pairs"] = [];
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) pairs.push({ a: i, b: j, similarity: Math.round(sim(items[i], items[j]) * 1000) / 1000 });
  const max = pairs.reduce((m, p) => Math.max(m, p.similarity), 0);
  const base = DIVERSITY_THRESHOLD[stage];
  const threshold = ctx.relaxedThreshold && ctx.relaxedThreshold > base ? ctx.relaxedThreshold : base;
  const limited = threshold > base;
  return {
    metric,
    threshold,
    pairs,
    max_similarity: max,
    passed: max <= threshold + 1e-9,
    constraint_limited: limited,
    note: limited ? `위치 고정 때문에 순서를 더 벌릴 수 없어 기준을 ${threshold.toFixed(2)}로 완화했습니다.` : null,
  };
}

// ───────── 순서 탐색 ─────────

export interface OrderHint {
  front: { types: string[]; roleTags: string[] };
  back: { types: string[]; roleTags: string[] };
}

type OrderPod = Pick<PodTemplate, "id" | "type" | "role_tags" | "locked_position">;

/** 결정적 의사 난수(표본 탐색용) */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** 고정 위치를 지키는 후보 공간. 자유 POD가 7개 이하면 전수, 많으면 표본 */
export function orderSpace(pods: OrderPod[], maxEnumerate = 7, samples = 3000): string[][] {
  const free = pods.filter((p) => !p.locked_position).map((p) => p.id);
  const place = (perm: string[]) => {
    let k = 0;
    return pods.map((p) => (p.locked_position ? p.id : perm[k++]!));
  };
  if (free.length <= maxEnumerate) {
    const out: string[][] = [];
    const rec = (rest: string[], acc: string[]) => {
      if (!rest.length) return void out.push(place(acc));
      rest.forEach((x, i) => rec([...rest.slice(0, i), ...rest.slice(i + 1)], [...acc, x]));
    };
    rec(free, []);
    return out;
  }
  const rand = rng(free.length * 7919);
  const seen = new Set<string>();
  const out: string[][] = [];
  for (let n = 0; n < samples; n++) {
    const p = [...free];
    for (let i = p.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [p[i], p[j]] = [p[j]!, p[i]!];
    }
    const key = p.join(",");
    if (!seen.has(key)) {
      seen.add(key);
      out.push(place(p));
    }
  }
  out.unshift(place(free));
  return out;
}

/** 페르소나 힌트를 반영한 목표 순서: 앞쪽 POD → 그 밖 → 뒤쪽 POD(고정 POD는 제자리) */
export function hintOrder(pods: OrderPod[], hint: OrderHint): string[] {
  const score = (p: OrderPod) => {
    const front = hint.front.types.includes(p.type) || p.role_tags.some((t) => hint.front.roleTags.includes(t));
    const back = hint.back.types.includes(p.type) || p.role_tags.some((t) => hint.back.roleTags.includes(t));
    return front && !back ? 0 : back && !front ? 2 : 1;
  };
  const free = pods.filter((p) => !p.locked_position);
  const sorted = [...free].sort((a, b) => score(a) - score(b) || free.indexOf(a) - free.indexOf(b));
  let k = 0;
  return pods.map((p) => (p.locked_position ? p.id : sorted[k++]!.id));
}

const dist = (a: string[], b: string[]) => 1 - orderSimilarity(a, b);

/**
 * 순서 후보 탐색: 소구 강도로 첫 안(low=원래 순서 가까이, high=페르소나 힌트 가까이, medium=중간),
 * 둘째는 첫 안에서 가장 먼 안, 셋째는 두 안 모두에서 먼 안.
 */
export function searchOrders(pods: OrderPod[], intensity: "low" | "medium" | "high", hint: OrderHint, count: number): { orders: string[][]; relaxedThreshold?: number } {
  const space = orderSpace(pods);
  const original = pods.map((p) => p.id);
  const target = hintOrder(pods, hint);
  const pick = (score: (o: string[]) => number, exclude: string[][]) => {
    let best: string[] | null = null;
    let bestScore = -Infinity;
    for (const o of space) {
      if (exclude.some((e) => e.join() === o.join())) continue;
      const s = score(o);
      if (s > bestScore + 1e-12) {
        best = o;
        bestScore = s;
      }
    }
    return best;
  };
  const first =
    intensity === "low"
      ? pick((o) => -dist(o, original), [])!
      : intensity === "high"
        ? pick((o) => -dist(o, target), [])!
        : pick((o) => -Math.max(dist(o, original), dist(o, target)) - 0.001 * Math.abs(dist(o, original) - dist(o, target)), [])!;
  const orders = [first];
  while (orders.length < count) {
    const next = pick((o) => Math.min(...orders.map((x) => dist(o, x))), orders);
    if (!next) break;
    orders.push(next);
  }
  let maxSim = 0;
  for (let i = 0; i < orders.length; i++) for (let j = i + 1; j < orders.length; j++) maxSim = Math.max(maxSim, orderSimilarity(orders[i]!, orders[j]!));
  return { orders, ...(maxSim > DIVERSITY_THRESHOLD.order ? { relaxedThreshold: Math.round(maxSim * 1000) / 1000 } : {}) };
}
