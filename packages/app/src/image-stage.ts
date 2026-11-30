import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "@crm/db";
import { MSG, canonicalHash, checkImagePrompt, sceneTemplatesFor } from "@crm/domain";
import { appendAudit } from "./audit.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { invalidate } from "./invalidate.js";
import { isUuid, loadOwnedProject, withProjectMutation } from "./project-tx.js";
import { refreshListStatus } from "./projects.js";
import { enqueueJob } from "./queue.js";
import { imageGateProblems, loadProjectState, podProductIds, type ProjectState } from "./snapshot.js";
import type { BlobStore } from "./ports.js";

interface Actor {
  ownerId: string;
  actorUserId: string;
}
const rev = { expected_revision: z.number().int().optional() };

function templatesFor(state: ProjectState, slotKey: string): string[] {
  const slot = state.slots.find((s) => s.slot_key === slotKey);
  if (!slot) return [];
  if (slot.purpose === "graphic") return sceneTemplatesFor(null);
  const ids = podProductIds(state)[slot.pod_id] ?? [];
  const p = state.products.find((x) => ids.includes(x.id));
  return sceneTemplatesFor(p?.category ?? null);
}

export const ImagePromptSchema = z.object({
  variant_id: z.string(),
  slot_key: z.string(),
  prompt: z.string().trim().min(1, "프롬프트를 입력하세요.").max(4000, "프롬프트는 4000자 이하여야 합니다."),
  template: z.string(),
  ...rev,
});

/**
 * 프롬프트 검수 게이트의 편집 저장(F-23): 현재 생성·designed·의존성 일치일 때만.
 * 사람이 고친 프롬프트도 이미지 프롬프트 정책으로 다시 검사합니다(원칙 8). 이전 값은 history에 남깁니다.
 */
export async function editImagePrompt(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = ImagePromptSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const gen = state.generations.image;
    const old = gen?.variants.find((v) => v.id === input.variant_id);
    if (!gen || !old) throw notFound(MSG.variantNotFound);
    if (gen.status !== "designed") throw badRequest("프롬프트는 이미지를 만들기 전(검수 단계)에만 고칠 수 있습니다.");
    const slot = state.slots.find((s) => s.slot_key === input.slot_key && s.kind === "image");
    if (!slot) throw notFound("이미지 슬롯을 찾을 수 없습니다.");
    const templates = templatesFor(state, input.slot_key);
    if (!templates.includes(input.template)) throw badRequest(`사용 장면은 ${templates.join(", ")} 중에서 고르세요.`);
    const sources = state.slots.filter((s) => s.pod_id === slot.pod_id && s.kind === "copy" && s.source_text).map((s) => s.source_text!);
    const problems = checkImagePrompt({ prompt: input.prompt, sources, productNames: state.products.map((p) => p.name) });
    if (problems.length) throw badRequest(`프롬프트 정책 위반: ${problems.join(" / ")}`);
    const slots = { ...((old.payload as { slots?: Record<string, { prompt: string; scene_spec: Record<string, unknown> }> }).slots ?? {}) };
    const before = slots[input.slot_key];
    slots[input.slot_key] = { prompt: input.prompt, scene_spec: { ...(before?.scene_spec ?? {}), template: input.template } };
    const payload = { ...(old.payload as object), slots };
    if (canonicalHash(payload) === old.payloadHash) return { variantId: old.id, changed: false };
    await tx.update(schema.variants).set({ replacedAt: new Date() }).where(and(eq(schema.variants.id, old.id), isNull(schema.variants.replacedAt)));
    const [row] = await tx
      .insert(schema.variants)
      .values({
        projectId: project.id,
        generationId: gen.id,
        position: old.position,
        title: old.title,
        strategy: old.strategy,
        reason: old.reason,
        payload,
        payloadHash: canonicalHash(payload),
        editedFromId: old.id,
        editedSlots: [...new Set([...(old.editedSlots ?? []), input.slot_key])],
      })
      .returning({ id: schema.variants.id });
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "image_prompt_edited",
      payload: { variant_id: row!.id, from_variant_id: old.id, slot_key: input.slot_key, before, after: slots[input.slot_key] },
    });
    return { variantId: row!.id, changed: true };
  });
}

export const ApproveRenderSchema = z.object({ reviewer: z.string().trim().min(1, MSG.reviewerRequired).max(80, MSG.reviewerTooLong), ...rev });

/** 프롬프트 승인과 렌더(F-23): 검수자 필수, 제품 특징 게이트 통과 → 202 */
export async function approveRender(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = ApproveRenderSchema.parse(raw);
  const { result } = await withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const gen = state.generations.image;
    if (!gen || gen.status !== "designed") throw badRequest("검수할 이미지 프롬프트가 없습니다.");
    const gate = imageGateProblems(state);
    if (gate.length) throw badRequest(gate.join(" "));
    const images = gen.variants.length * state.slots.filter((s) => s.kind === "image").length;
    await tx.update(schema.generations).set({ status: "running" }).where(eq(schema.generations.id, gen.id));
    const job = await enqueueJob(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      kind: "render",
      stage: "image",
      inputFingerprint: gen.dependsOn,
      payload: { generation_id: gen.id, mode: "full" },
      message: "이미지 생성을 기다리는 중입니다.",
    });
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "image_prompts_approved",
      payload: { generation_id: gen.id, reviewer: input.reviewer, images, checks: images, job_id: job.id },
    });
    await refreshListStatus(tx, project);
    return job;
  });
  return result;
}

/** 입력이 바뀌어 다시 만들어야 하는 이미지(stale)만 다시 렌더(제품 특징·레퍼런스 변경 뒤) */
export async function rerenderStale(db: Db, actor: Actor, projectId: string) {
  const { result } = await withProjectMutation(db, { ...actor, projectId }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const gen = state.generations.image;
    if (!gen || gen.status !== "completed") throw badRequest("다시 만들 이미지가 없습니다.");
    const gate = imageGateProblems(state);
    if (gate.length) throw badRequest(gate.join(" "));
    await tx.update(schema.generations).set({ status: "running" }).where(eq(schema.generations.id, gen.id));
    const job = await enqueueJob(tx, { projectId: project.id, ownerId: actor.ownerId, kind: "render", stage: "image", inputFingerprint: gen.dependsOn, payload: { generation_id: gen.id, mode: "full" } });
    await refreshListStatus(tx, project);
    return job;
  });
  return result;
}

async function imageJobContext(db: Db, actor: Actor, projectId: string, imageId: string) {
  if (!isUuid(imageId)) throw notFound("이미지를 찾을 수 없습니다.");
  return { imageId };
}

export const RecheckSchema = z.object({ image_id: z.string(), ...rev });

/** AI 재검사(F-28): 전체 작업이 끝났을 때만. 이전 결과는 보관되고 검사 결과·관련 확인·최종 승인이 지워집니다. */
export async function recheckImage(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = RecheckSchema.parse(raw);
  await imageJobContext(db, actor, projectId, input.image_id);
  const { result } = await withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const gen = state.generations.image;
    const img = state.images.find((i) => i.id === input.image_id);
    if (!gen || !img) throw notFound("이미지를 찾을 수 없습니다.");
    if (gen.status !== "completed") throw badRequest("이미지 작업이 끝난 뒤에 다시 검사할 수 있습니다.");
    const [prevReview] = await tx.select().from(schema.imageReviews).where(and(eq(schema.imageReviews.imageId, img.id), isNull(schema.imageReviews.supersededAt)));
    const ops = await invalidate(tx, state, { kind: "image_rechecked", imageId: img.id }, actor);
    await tx.update(schema.generations).set({ status: "running" }).where(eq(schema.generations.id, gen.id));
    const job = await enqueueJob(tx, { projectId: project.id, ownerId: actor.ownerId, kind: "check_image", stage: "image", inputFingerprint: gen.dependsOn, payload: { generation_id: gen.id, image_id: img.id } });
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "check-image",
      payload: { image_id: img.id, previous: prevReview ? { status: prevReview.status, summary: prevReview.summary, rules_version: prevReview.rulesVersion } : null, invalidated: ops.map((o) => o.op) },
    });
    return job;
  });
  return result;
}

export const RegenerateSchema = z.object({
  image_id: z.string(),
  reason: z.string().trim().min(1, "재생성 사유를 입력하세요.").max(2000, "재생성 사유는 2000자 이하여야 합니다."),
  template: z.string().optional(),
  ...rev,
});

/** 이 이미지만 재생성(F-28): 사유 필수, 장면 지정 가능. 이미지 선택을 풀고 최종 승인을 취소합니다. */
export async function regenerateImage(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = RegenerateSchema.parse(raw);
  await imageJobContext(db, actor, projectId, input.image_id);
  const { result } = await withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const gen = state.generations.image;
    const img = state.images.find((i) => i.id === input.image_id);
    if (!gen || !img) throw notFound("이미지를 찾을 수 없습니다.");
    if (gen.status !== "completed") throw badRequest("이미지 작업이 끝난 뒤에 다시 만들 수 있습니다.");
    if (input.template && !templatesFor(state, img.slotKey).includes(input.template)) throw badRequest("이 슬롯에서 쓸 수 없는 사용 장면입니다.");
    const gate = imageGateProblems(state);
    if (gate.length) throw badRequest(gate.join(" "));
    const ops = await invalidate(tx, state, { kind: "image_regenerated", imageId: img.id }, actor);
    await tx.update(schema.images).set({ status: "pending" }).where(and(eq(schema.images.id, img.id), isNull(schema.images.supersededAt)));
    await tx.update(schema.generations).set({ status: "running" }).where(eq(schema.generations.id, gen.id));
    const job = await enqueueJob(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      kind: "regenerate_image",
      stage: "image",
      inputFingerprint: gen.dependsOn,
      payload: { generation_id: gen.id, image_id: img.id, reason: input.reason, template: input.template ?? null },
    });
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "regenerate-image",
      payload: { image_id: img.id, reason: input.reason, template: input.template ?? null, invalidated: ops.map((o) => o.op) },
    });
    await refreshListStatus(tx, project);
    return job;
  });
  return result;
}

/** 생성 이미지 파일: 소유권을 먼저 확인합니다(F-04). */
export async function readImageFile(db: Db, blobs: BlobStore, ownerId: string, projectId: string, imageId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  if (!isUuid(imageId)) throw notFound();
  const [img] = await db.select().from(schema.images).where(and(eq(schema.images.id, imageId), eq(schema.images.projectId, project.id)));
  if (!img?.blobSha256) throw notFound();
  const [blob] = await db.select().from(schema.blobs).where(eq(schema.blobs.sha256, img.blobSha256));
  if (!blob) throw new AppError(404, MSG.notFound, "not_found");
  return { bytes: await blobs.get(blob.storageKey), mime: blob.mime };
}

/** 이미지 단계 화면용: 현재 이미지 생성의 이미지별 검사 결과와 이력 */
export async function imageDetails(db: Db, ownerId: string, projectId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const state = await loadProjectState(db, project);
  const gen = state.generations.image;
  if (!gen) return { images: [], templates: {} };
  const variantIds = gen.variants.map((v) => v.id);
  const all = variantIds.length ? await db.select().from(schema.images).where(and(eq(schema.images.projectId, project.id))) : [];
  const mine = all.filter((i) => i.variantId && variantIds.includes(i.variantId));
  const reviews = mine.length ? await db.select().from(schema.imageReviews).where(eq(schema.imageReviews.projectId, project.id)) : [];
  const templates: Record<string, string[]> = {};
  for (const s of state.slots.filter((x) => x.kind === "image")) templates[s.slot_key] = templatesFor(state, s.slot_key);
  return {
    templates,
    images: mine
      .filter((i) => !i.supersededAt)
      .map((i) => {
        const review = reviews.filter((r) => r.imageId === i.id && !r.supersededAt)[0] ?? null;
        return {
          id: i.id,
          variant_id: i.variantId,
          slot_key: i.slotKey,
          version: i.version,
          status: i.status,
          sha256: i.blobSha256,
          prompt_text: i.promptText,
          scene_spec: i.sceneSpec,
          regeneration_reason: i.regenerationReason,
          auto_regenerations: i.autoRegenerations,
          duration_ms: i.durationMs,
          created_at: i.createdAt,
          review: review ? { status: review.status, checks: review.checks, summary: review.summary, model: review.model, rules_version: review.rulesVersion, at: review.at } : null,
          history: mine
            .filter((h) => h.variantId === i.variantId && h.slotKey === i.slotKey && h.supersededAt)
            .sort((a, b) => b.version - a.version)
            .map((h) => ({ id: h.id, version: h.version, reason: h.regenerationReason, created_at: h.createdAt })),
        };
      }),
  };
}
