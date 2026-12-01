import { and, eq, isNull, max } from "drizzle-orm";
import { z } from "zod";
import { schema, isUniqueViolation, type Db, type Tx } from "@crm/db";
import { MSG } from "@crm/domain";
import { appendAudit } from "./audit.js";
import { AppError, badRequest, conflict, notFound } from "./errors.js";
import { decodeBase64Image, normalizeUpload, type NormalizedImage } from "./images.js";
import { invalidate } from "./invalidate.js";
import { isUuid, loadOwnedProject, withProjectMutation } from "./project-tx.js";
import { refreshListStatus } from "./projects.js";
import { loadProjectState } from "./snapshot.js";
import type { BlobStore } from "./ports.js";

interface Actor {
  ownerId: string;
  actorUserId: string;
}

export const MAX_PRODUCT_REFS = 6;
export const MAX_POD_STYLE_REFS = 3;
const name120 = z.string().trim().min(1, "파일 이름이 필요합니다.").max(120, "파일 이름은 120자 이하여야 합니다.");
const role = z.enum(["product", "color", "style"]);

const ProductRefAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), name: name120, data_base64: z.string(), role: role.default("product"), expected_revision: z.number().int().optional() }),
  z.object({ action: z.literal("role"), ref_id: z.string(), role, expected_revision: z.number().int().optional() }),
  z.object({ action: z.literal("remove"), ref_id: z.string(), expected_revision: z.number().int().optional() }),
]);

const PodRefAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), pod_id: z.string(), name: name120, data_base64: z.string(), expected_revision: z.number().int().optional() }),
  z.object({ action: z.literal("remove"), ref_id: z.string(), expected_revision: z.number().int().optional() }),
]);

/** 정규화한 파일을 해시 주소로 저장하고 blobs 행을 남깁니다(같은 내용은 한 번만). */
export async function storeBlob(tx: Tx, blobs: BlobStore, img: NormalizedImage): Promise<string> {
  const stored = await blobs.put(img.bytes);
  await tx
    .insert(schema.blobs)
    .values({ sha256: stored.sha256, size: stored.size, mime: "image/jpeg", width: img.width, height: img.height, storageKey: stored.storageKey })
    .onConflictDoNothing();
  return stored.sha256;
}

/**
 * 제품 레퍼런스 추가·역할 변경·삭제(F-19). 바꾸면 그 제품의 특징 초안을 지우고
 * 그 제품이 들어간 이미지만 무효화합니다. 삭제해도 파일과 행은 남습니다(보관 라운드가 참조).
 */
export async function updateProductReferences(db: Db, blobs: BlobStore, actor: Actor, projectId: string, productId: string, raw: unknown) {
  const input = ProductRefAction.parse(raw);
  if (!isUuid(productId)) throw notFound("제품을 찾을 수 없습니다.");
  // 무거운 이미지 처리는 잠금 밖에서
  const img = input.action === "add" ? await normalizeUpload(decodeBase64Image(input.data_base64)) : null;
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const product = state.products.find((p) => p.id === productId);
    if (!product) throw notFound("제품을 찾을 수 없습니다.");
    const active = state.productRefs.filter((r) => r.productId === productId);
    let detail: Record<string, unknown>;

    if (input.action === "add") {
      if (active.length >= MAX_PRODUCT_REFS) throw badRequest(`제품 레퍼런스는 제품마다 ${MAX_PRODUCT_REFS}장까지 올릴 수 있습니다.`);
      const sha = await storeBlob(tx, blobs, img!);
      if (active.some((r) => r.blobSha256 === sha)) throw conflict("이미 등록된 레퍼런스입니다.", "duplicate_reference");
      const [ord] = await tx.select({ n: max(schema.productReferences.ordinal) }).from(schema.productReferences).where(eq(schema.productReferences.productId, productId));
      let row;
      try {
        [row] = await tx
          .insert(schema.productReferences)
          .values({ projectId: project.id, productId, blobSha256: sha, name: input.name, role: input.role, qualityWarnings: img!.warnings, ordinal: (ord?.n ?? -1) + 1 })
          .returning();
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict("이미 등록된 레퍼런스입니다.", "duplicate_reference");
        throw err;
      }
      detail = { action: "add", ref_id: row!.id, name: input.name, role: input.role, sha256: sha, quality_warnings: img!.warnings };
    } else {
      const ref = active.find((r) => r.id === input.ref_id);
      if (!isUuid(input.ref_id) || !ref) throw notFound("레퍼런스를 찾을 수 없습니다.");
      if (input.action === "role") {
        if (ref.role === input.role) return { changed: false };
        // 역할은 레퍼런스 키의 일부이므로 기존 행을 닫고 같은 파일로 새 행을 만듭니다(닫힘 1회 규칙).
        await tx.update(schema.productReferences).set({ removedAt: new Date() }).where(and(eq(schema.productReferences.id, ref.id), isNull(schema.productReferences.removedAt)));
        const [row] = await tx
          .insert(schema.productReferences)
          .values({ projectId: project.id, productId, blobSha256: ref.blobSha256, name: ref.name, role: input.role, qualityWarnings: ref.qualityWarnings, ordinal: ref.ordinal })
          .returning();
        detail = { action: "role", ref_id: row!.id, previous_ref_id: ref.id, before: ref.role, after: input.role };
      } else {
        await tx.update(schema.productReferences).set({ removedAt: new Date() }).where(and(eq(schema.productReferences.id, ref.id), isNull(schema.productReferences.removedAt)));
        detail = { action: "remove", ref_id: ref.id, name: ref.name };
      }
    }
    const ops = await invalidate(tx, state, { kind: "product_references_changed", productId }, actor);
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "product_references_updated",
      payload: { product_id: productId, ...detail, invalidated: ops.map((o) => o.op) },
    });
    await refreshListStatus(tx, project);
    return { changed: true, ...detail };
  });
}

/** POD 연출 레퍼런스(F-21): POD마다 최대 3장. 바꾸면 image 단계를 무효화합니다. */
export async function updatePodReferences(db: Db, blobs: BlobStore, actor: Actor, projectId: string, raw: unknown) {
  const input = PodRefAction.parse(raw);
  const img = input.action === "add" ? await normalizeUpload(decodeBase64Image(input.data_base64)) : null;
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    let podId: string;
    let detail: Record<string, unknown>;
    if (input.action === "add") {
      podId = input.pod_id;
      if (!state.pods.some((p) => p.id === podId)) throw notFound("POD를 찾을 수 없습니다.");
      if (!state.slots.some((s) => s.pod_id === podId && s.kind === "image")) throw badRequest("이미지 슬롯이 없는 POD에는 연출 레퍼런스를 둘 수 없습니다.");
      const active = state.podStyleRefs.filter((r) => r.podId === podId);
      if (active.length >= MAX_POD_STYLE_REFS) throw badRequest(`POD 연출 레퍼런스는 POD마다 ${MAX_POD_STYLE_REFS}장까지 올릴 수 있습니다.`);
      const sha = await storeBlob(tx, blobs, img!);
      if (active.some((r) => r.blobSha256 === sha)) throw conflict("이미 등록된 레퍼런스입니다.", "duplicate_reference");
      const [row] = await tx
        .insert(schema.podStyleReferences)
        .values({ projectId: project.id, podId, blobSha256: sha, name: input.name, qualityWarnings: img!.warnings, ordinal: active.length })
        .returning();
      detail = { action: "add", ref_id: row!.id, name: input.name, quality_warnings: img!.warnings };
    } else {
      const ref = state.podStyleRefs.find((r) => r.id === input.ref_id);
      if (!isUuid(input.ref_id) || !ref) throw notFound("레퍼런스를 찾을 수 없습니다.");
      podId = ref.podId;
      await tx.update(schema.podStyleReferences).set({ removedAt: new Date() }).where(and(eq(schema.podStyleReferences.id, ref.id), isNull(schema.podStyleReferences.removedAt)));
      detail = { action: "remove", ref_id: ref.id };
    }
    const ops = await invalidate(tx, state, { kind: "pod_style_references_changed", podId }, actor);
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "pod_style_references_updated",
      payload: { pod_id: podId, ...detail, invalidated: ops.map((o) => o.op) },
    });
    await refreshListStatus(tx, project);
    return { changed: true, ...detail };
  });
}

/** 레퍼런스 파일: 소유권을 먼저 확인합니다(F-04). 삭제된 레퍼런스도 보관 라운드 표시를 위해 내보냅니다. */
export async function readReferenceFile(db: Db, blobs: BlobStore, ownerId: string, projectId: string, refId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  if (!isUuid(refId)) throw notFound();
  const [p] = await db
    .select({ sha: schema.productReferences.blobSha256 })
    .from(schema.productReferences)
    .where(and(eq(schema.productReferences.id, refId), eq(schema.productReferences.projectId, project.id)));
  const [s] = p
    ? [undefined]
    : await db
        .select({ sha: schema.podStyleReferences.blobSha256 })
        .from(schema.podStyleReferences)
        .where(and(eq(schema.podStyleReferences.id, refId), eq(schema.podStyleReferences.projectId, project.id)));
  const sha = p?.sha ?? s?.sha;
  if (!sha) throw notFound();
  const [blob] = await db.select().from(schema.blobs).where(eq(schema.blobs.sha256, sha));
  if (!blob) throw new AppError(404, MSG.notFound, "not_found");
  return { bytes: await blobs.get(blob.storageKey), mime: blob.mime };
}
