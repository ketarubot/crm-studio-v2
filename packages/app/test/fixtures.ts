import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, type Db } from "@crm/db";
import { canonicalHash, sceneTemplatesFor, type Stage } from "@crm/domain";
import {
  LocalBlobStore,
  ProviderError,
  createProject,
  type AiCallRecord,
  type CandidateGenerator,
  type CandidateGeneratorInput,
  type ImageRenderer,
  type JobDeps,
} from "../src/index.js";

let seq = 0;
/** 테스트마다 다른 사용자(데이터 분리). 비밀번호 해시는 더미 */
export async function makeUser(db: Db) {
  const nick = `u${Date.now().toString(36)}${(seq++).toString(36)}${randomBytes(2).toString("hex")}`;
  const [u] = await db.insert(schema.users).values({ nickname: nick, nicknameKey: nick, passwordHash: "x" }).returning();
  return u!;
}

export const copySlot = (id: string, text: string, role = "headline") => ({ id, role, source_text: text });
export const imageSlot = (id: string, purpose = "product") => ({ id, aspect_ratio: "4:3", purpose });

/** POD 3개(hero: 제품 p1 + 이미지, grid: 제품 p2 + 이미지, legal: 고지만) */
export function threePodInput() {
  return {
    brief: { persona: "gaming", intensity: "medium" },
    products: [
      { key: "p1", name: "갤럭시 Z 폴드8", category: "foldable_phone" },
      { key: "p2", name: "갤럭시 버즈", category: "earbuds" },
    ],
    pods: [
      { id: "pod_hero", label: "히어로", type: "hero", products: ["p1"], image_slots: [imageSlot("main")], copy_slots: [copySlot("headline", "펼치면 더 큰 화면"), copySlot("body", "최대 10% 결제일 할인", "body")] },
      { id: "pod_grid", label: "함께 사면 좋은 제품", type: "product_single", products: ["p2"], image_slots: [imageSlot("main")], copy_slots: [copySlot("headline", "버즈와 함께")] },
      { id: "pod_legal", label: "유의 사항", type: "legal", copy_slots: [copySlot("legal", "이벤트는 조기 종료될 수 있습니다.", "legal")] },
    ],
  };
}

export function onePodInput() {
  return {
    brief: { persona: "work", intensity: "low" },
    products: [],
    pods: [{ id: "pod_only", label: "단일", type: "text", copy_slots: [copySlot("headline", "하나뿐인 POD")] }],
  };
}

export async function makeProject(db: Db, ownerId: string, input: unknown = threePodInput()) {
  return createProject(db, ownerId, input);
}

const call = (purpose: string, outcome: AiCallRecord["outcome"] = "ok", attempt?: Record<string, unknown>): AiCallRecord => ({
  purpose,
  provider: "fake",
  model: "fake-1",
  promptSha256: canonicalHash({ purpose, attempt }),
  responseId: `resp_${randomBytes(4).toString("hex")}`,
  usage: { input_tokens: 10, output_tokens: 5 },
  outcome,
  attempt: attempt ?? null,
});

/** AI를 부르지 않는 합성 후보 생성기 */
export class FakeGenerator implements CandidateGenerator {
  calls: CandidateGeneratorInput[] = [];
  /** 생성 중에 실행할 동작(입력 변경 시뮬레이션 등) */
  during?: () => Promise<void>;
  failWith?: ProviderError;
  /** 검증 실패 후보를 섞어 보냄 */
  invalid = false;

  async generate(input: CandidateGeneratorInput) {
    this.calls.push(input);
    if (this.during) await this.during();
    if (this.failWith) throw this.failWith;
    const variants = Array.from({ length: input.candidateCount }, (_, i) => this.variant(input, i));
    const calls = variants.map((_, i) => call(`generate.${input.stage}`, "ok", { variant_index: i, round: 1 }));
    if (this.invalid) {
      variants[0]!.reason = "";
      calls.push(call(`generate.${input.stage}`, "invalid", { variant_index: 0, round: 1 }));
    }
    return { variants, calls };
  }

  private variant(input: CandidateGeneratorInput, i: number) {
    const base = { title: `${input.stage} ${i + 1}안`, strategy: `전략${i + 1}`, reason: `합성 후보 ${i + 1}` };
    if (input.stage === "order") {
      const ids = input.pods.map((p) => p.id);
      const free = input.pods.filter((p) => !p.locked_position).map((p) => p.id);
      const rotated = [...free.slice(i % free.length), ...free.slice(0, i % free.length)];
      let k = 0;
      const order = ids.map((id, idx) => (input.pods[idx]!.locked_position ? id : rotated[k++]!));
      return { ...base, payload: { order } };
    }
    if (input.stage === "copy") {
      const slots: Record<string, string> = {};
      // 정책을 지키는 합성 카피: 원문 단어 순서만 돌려 길이·수치를 그대로 유지
      for (const s of input.slots)
        if (s.kind === "copy" && s.role !== "spec" && s.role !== "legal" && s.source_text) {
          const w = s.source_text.split(" ");
          slots[s.slot_key] = [...w.slice(i % w.length), ...w.slice(0, i % w.length)].join(" ");
        }
      return { ...base, payload: { subject: `메일 제목 ${["가", "나", "다"][i]}`, slots } };
    }
    const slots: Record<string, unknown> = {};
    for (const s of input.slots)
      if (s.kind === "image") {
        const cat = s.purpose === "graphic" ? null : (input.products.find((p) => s.product_keys.includes(p.key))?.category ?? null);
        slots[s.slot_key] = { prompt: `장면 ${["가", "나", "다"][i]} ${s.slot_key}`, scene_spec: { template: sceneTemplatesFor(cat)[0] } };
      }
    return { ...base, payload: { slots } };
  }
}

/** 합성 이미지 렌더러. failAt번째 호출에서 지정한 오류를 냅니다. */
export class FakeRenderer implements ImageRenderer {
  acceptsReferences = true;
  inputs: { prompt: string; references: number }[] = [];
  count = 0;
  failAt: number | null = null;
  failKind: "rate_limited" | "failed" = "rate_limited";

  async render(input: { slotKey: string; prompt: string; references?: { mime: string; data: Uint8Array }[] }) {
    this.count++;
    this.inputs.push({ prompt: input.prompt, references: input.references?.length ?? 0 });
    if (this.failAt !== null && this.count === this.failAt) {
      throw new ProviderError(this.failKind, "한도", [call("image.render", this.failKind === "rate_limited" ? "rate_limited" : "provider_error")]);
    }
    const bytes = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: (this.count * 40) % 255, g: 120, b: 200 } } }).png().toBuffer();
    return { bytes: new Uint8Array(bytes), mime: "image/png", width: 64, height: 48, calls: [call("image.render")] };
  }
}

export function makeDeps(db: Db, overrides: Partial<JobDeps> = {}): JobDeps & { generator: FakeGenerator; renderer: FakeRenderer } {
  return {
    db,
    generator: new FakeGenerator(),
    renderer: new FakeRenderer(),
    blobs: new LocalBlobStore(mkdtempSync(join(tmpdir(), "crm-blobs-"))),
    ...overrides,
  } as JobDeps & { generator: FakeGenerator; renderer: FakeRenderer };
}

export const RUN = { workerId: "test-worker", leaseMs: 30_000 };

export const stageOf = (view: { stages: { stage: string }[] }, stage: Stage) => view.stages.find((s) => s.stage === stage) as never as {
  stage: Stage;
  status: string;
  message: string | null;
  generation: { id: string; round: number; status: string; variants: { id: string; payload: Record<string, unknown>; images: { id: string; status: string }[] }[] } | null;
  selection: { id: string; variant_id: string; auto: boolean } | null;
};

// ───────── 제품 입력(5단계) 보조 ─────────
import sharp from "sharp";
import { confirmFeatures, saveFeatureDraft, updateProductReferences } from "../src/index.js";

/** 테스트용 사진(PNG, base64). seed로 내용을 바꿔 해시가 다르게 */
export async function samplePhoto(seed = 0, opts: { width?: number; height?: number; dark?: boolean } = {}): Promise<string> {
  const width = opts.width ?? 1200;
  const height = opts.height ?? 900;
  const bg = opts.dark ? { r: 10, g: 10, b: 12 } : { r: 255, g: 255, b: 255 };
  const stripes = Array.from({ length: 12 }, (_, i) => ({
    input: { create: { width: Math.round(width / 24), height, channels: 3 as const, background: { r: (i * 37 + seed * 13) % 200, g: 60, b: 90 } } },
    left: Math.round((i * width) / 12),
    top: 0,
  }));
  const buf = await sharp({ create: { width, height, channels: 3, background: bg } }).composite(stripes).png().toBuffer();
  return buf.toString("base64");
}

/** 제품 레퍼런스 1장 + 특징 확정까지(이미지 생성 게이트 통과용) */
export async function confirmProductForImages(db: Db, deps: Pick<JobDeps, "blobs">, actor: { ownerId: string; actorUserId: string }, projectId: string, productId: string, seed = 0) {
  await updateProductReferences(db, deps.blobs, actor, projectId, productId, { action: "add", name: `photo-${seed}.png`, data_base64: await samplePhoto(seed), role: "product" });
  await saveFeatureDraft(db, actor, projectId, productId, {
    fields: [
      { id: "f_shape", label: "전체 형태", value: `세로로 긴 직사각형 ${seed}`, status: "filled" },
      { id: "f_color", label: "색상·마감", value: "", status: "not_visible" },
    ],
    uncertainties: "",
  });
  await confirmFeatures(db, actor, projectId, productId, {});
}
