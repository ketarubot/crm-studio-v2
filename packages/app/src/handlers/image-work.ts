import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull, max } from "drizzle-orm";
import { schema, type Db } from "@crm/db";
import {
  ACCEPTED_RULES_VERSIONS,
  CHECK_RULES_VERSION,
  CHECK_SCHEMA,
  MSG,
  buildCheckItems,
  buildCheckPrompt,
  buildRenderPrompt,
  emptyCheck,
  parseCheck,
  type FeatureField,
  type FlatSlot,
  type RenderRef,
} from "@crm/domain";
import { ProviderError } from "../ports.js";
import { JobSupersededError, assertJobCurrent, type JobRow } from "../queue.js";
import { expectedRenderFingerprint, loadProjectState, podProductIds, type ProjectState } from "../snapshot.js";
import { type JobDeps, lockJobProject, recordAiCalls } from "./common.js";
import { JobFailure } from "./generate.js";

type Variant = ProjectState["generations"]["image"] extends infer G ? (G extends { variants: (infer V)[] } ? V : never) : never;
type SlotSpec = { prompt?: string; scene_spec?: Record<string, unknown> };

async function blobBytes(db: Db, deps: JobDeps, sha: string) {
  const [b] = await db.select().from(schema.blobs).where(eq(schema.blobs.sha256, sha));
  if (!b) throw new Error("파일을 찾을 수 없습니다.");
  return { mime: b.mime, data: await deps.blobs.get(b.storageKey) };
}

function linkedProducts(state: ProjectState, slot: FlatSlot) {
  const ids = podProductIds(state)[slot.pod_id] ?? [];
  return state.products.filter((p) => ids.includes(p.id));
}

function confirmedFields(state: ProjectState, productId: string): FeatureField[] {
  const p = state.products.find((x) => x.id === productId);
  const set = p?.confirmedFeatureSetId ? state.featureSets.get(p.confirmedFeatureSetId) : undefined;
  return (set?.fields as FeatureField[] | undefined) ?? [];
}

/** 레퍼런스 순서: 연결 제품의 product → color → style, 그 뒤 POD 연출 레퍼런스(F-24) */
function orderedRefs(state: ProjectState, slot: FlatSlot) {
  const prods = linkedProducts(state, slot);
  const refs: { id: string; sha: string; role: RenderRef["role"]; product?: string }[] = [];
  for (const role of ["product", "color", "style"] as const)
    for (const p of prods) for (const r of state.productRefs.filter((x) => x.productId === p.id && x.role === role)) refs.push({ id: r.id, sha: r.blobSha256, role, product: p.name });
  if (slot.purpose === "graphic") refs.splice(0, refs.length);
  for (const r of state.podStyleRefs.filter((x) => x.podId === slot.pod_id)) refs.push({ id: r.id, sha: r.blobSha256, role: "pod_style" });
  return refs;
}

const providerFailure = (err: unknown): never => {
  const pe = err as { kind?: string; message?: string };
  if (pe.kind === "rate_limited") throw new JobFailure("rate_limited", pe.message ?? MSG.providerRateLimited, "rate_limited");
  if (pe.kind === "not_configured") throw new JobFailure("failed", MSG.providerNotConfigured, "not_configured");
  if (pe.kind === "failed" || pe.kind === "invalid") throw new JobFailure("failed", pe.message ?? MSG.providerFailed, "provider_failed");
  throw err;
};

/** 이미지 1장 렌더 + 체크포인트(이미지 행·job_steps·호출 기록을 한 트랜잭션에) */
export async function renderImage(
  deps: JobDeps,
  job: JobRow,
  state: ProjectState,
  variant: Variant,
  slot: FlatSlot,
  opts: { stepKey: string; reason?: string | null; template?: string | null; autoRegenerations?: number; assembly?: { id: string; slotKey: string } },
): Promise<string> {
  const { db } = deps;
  const spec = (((variant.payload as { slots?: Record<string, SlotSpec> }).slots ?? {})[slot.slot_key] ?? {}) as SlotSpec;
  const sceneSpec = { ...(spec.scene_spec ?? {}), ...(opts.template ? { template: opts.template } : {}) };
  const pod = state.pods.find((p) => p.id === slot.pod_id);
  const refs = deps.renderer.acceptsReferences ? orderedRefs(state, slot) : [];
  const prompt = buildRenderPrompt({
    prompt: `${spec.prompt ?? ""}${opts.template ? `\n사용 장면: ${opts.template}` : ""}`,
    aspectRatio: slot.aspect_ratio ?? "4:3",
    refs: refs.map((r) => ({ role: r.role, ...(r.product ? { product: r.product } : {}) })),
    features: slot.purpose === "graphic" ? [] : linkedProducts(state, slot).map((p) => ({ product: p.name, fields: confirmedFields(state, p.id) })),
    overlay: pod?.overlay_hint ?? null,
    reason: opts.reason ?? null,
  });
  const references = await Promise.all(refs.map((r) => blobBytes(db, deps, r.sha)));
  let out;
  try {
    out = await deps.renderer.render({ slotKey: slot.slot_key, aspectRatio: slot.aspect_ratio ?? "4:3", prompt, references });
  } catch (err) {
    if (err instanceof ProviderError) await recordAiCalls(db, job, err.calls, { kind: "variant", id: variant.id });
    return providerFailure(err);
  }
  const stored = await deps.blobs.put(out.bytes);
  const renderFp = expectedRenderFingerprint(state, variant.payload as Record<string, unknown>, slot.slot_key, opts.reason ?? null);
  return db.transaction(async (tx) => {
    await assertJobCurrent(tx, job);
    const locked = await lockJobProject(tx, job);
    const fresh = await loadProjectState(tx, locked);
    const gen = fresh.generations.image;
    if (!gen || gen.dependsOn !== job.inputFingerprint || !gen.variants.some((v) => v.id === variant.id)) throw new JobSupersededError();
    if (opts.assembly) {
      const [asm] = await tx.select().from(schema.assemblies).where(and(eq(schema.assemblies.id, opts.assembly.id), isNull(schema.assemblies.resetAt)));
      if (!asm) throw new JobSupersededError();
    }
    await tx
      .insert(schema.blobs)
      .values({ sha256: stored.sha256, size: stored.size, mime: out.mime, width: out.width || null, height: out.height || null, storageKey: stored.storageKey })
      .onConflictDoNothing();
    const ids = await recordAiCalls(tx, job, out.calls, { kind: "variant", id: variant.id });
    // 조립에서 다시 만든 이미지는 조립 소유(A3): 후보의 이미지 이력과 단계 선택을 건드리지 않음
    const owner = opts.assembly ? eq(schema.images.assemblyId, opts.assembly.id) : eq(schema.images.variantId, variant.id);
    const [ver] = await tx.select({ n: max(schema.images.version) }).from(schema.images).where(and(owner, eq(schema.images.slotKey, slot.slot_key)));
    const [prev] = await tx
      .select({ id: schema.images.id })
      .from(schema.images)
      .where(and(owner, eq(schema.images.slotKey, slot.slot_key), isNull(schema.images.supersededAt)));
    const newId = randomUUID();
    if (prev) await tx.update(schema.images).set({ supersededAt: new Date(), supersededBy: newId }).where(eq(schema.images.id, prev.id));
    await tx.insert(schema.images).values({
      id: newId,
      projectId: job.projectId,
      variantId: opts.assembly ? null : variant.id,
      assemblyId: opts.assembly?.id ?? null,
      slotKey: slot.slot_key,
      version: (ver?.n ?? 0) + 1,
      status: "done",
      blobSha256: stored.sha256,
      renderFingerprint: renderFp,
      promptText: prompt,
      sceneSpec,
      referenceSet: refs.map((r) => [r.id, r.sha, r.role]),
      regenerationReason: opts.reason ?? null,
      autoRegenerations: opts.autoRegenerations ?? 0,
      aiCallId: ids.at(-1) ?? null,
      durationMs: out.calls.at(-1)?.durationMs ?? null,
    });
    if (opts.assembly) {
      await tx
        .update(schema.assemblySlots)
        .set({ imageId: newId, uploadBlobSha256: null, crop: null, edited: true, updatedAt: new Date() })
        .where(and(eq(schema.assemblySlots.assemblyId, opts.assembly.id), eq(schema.assemblySlots.slotKey, opts.assembly.slotKey)));
      await tx.insert(schema.assemblyEdits).values({ projectId: job.projectId, assemblyId: opts.assembly.id, target: opts.assembly.slotKey, field: "image", before: null, after: { regenerated: newId, reason: opts.reason ?? null } });
    }
    await tx.insert(schema.jobSteps).values({ jobId: job.id, projectId: job.projectId, stepKey: opts.stepKey, status: "done", resultRef: newId });
    return newId;
  });
}

/** 이미지 1장 AI 검사(F-26). 이미지 해시와 규칙 버전이 같고 error가 아니면 다시 검사하지 않습니다. */
export async function checkImage(deps: JobDeps, job: JobRow, imageId: string): Promise<{ status: string; reviewId: string; items: ReturnType<typeof buildCheckItems>; checks: Record<string, { status: string; evidence: string }> }> {
  const { db } = deps;
  const [img] = await db.select().from(schema.images).where(eq(schema.images.id, imageId));
  if (!img?.blobSha256) throw new JobFailure("failed", "검사할 이미지가 없습니다.", "no_image");
  const [existing] = await db
    .select()
    .from(schema.imageReviews)
    .where(and(eq(schema.imageReviews.imageId, imageId), isNull(schema.imageReviews.supersededAt)))
    .orderBy(desc(schema.imageReviews.at));
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, job.projectId));
  const state = await loadProjectState(db, project!);
  const slot = state.slots.find((s) => s.slot_key === img.slotKey)!;
  const prods = linkedProducts(state, slot);
  const pod = state.pods.find((p) => p.id === slot.pod_id);
  const items = buildCheckItems({
    purpose: slot.purpose ?? "product",
    category: prods[0]?.category ?? null,
    features: prods.flatMap((p) => confirmedFields(state, p.id)),
    overlay: pod?.overlay_hint ?? null,
  });
  if (existing && existing.imageSha256 === img.blobSha256 && ACCEPTED_RULES_VERSIONS.includes(existing.rulesVersion) && existing.status !== "error") {
    return { status: existing.status, reviewId: existing.id, items, checks: (existing.checks ?? {}) as Record<string, { status: string; evidence: string }> };
  }

  let result: { status: "pass" | "fail" | "uncertain" | "error"; checks: Record<string, { status: string; evidence: string }>; summary: string };
  let callIds: string[] = [];
  let rateLimited = false;
  if (!items.length) result = emptyCheck();
  else if (!deps.checker) result = { status: "error", checks: {}, summary: "AI 검사 제공자가 설정되지 않아 검사하지 못했습니다." };
  else {
    const refs = prods.flatMap((p) => state.productRefs.filter((r) => r.productId === p.id && r.role === "product"));
    const images = [await blobBytes(db, deps, img.blobSha256), ...(await Promise.all(refs.map((r) => blobBytes(db, deps, r.blobSha256))))];
    const prompt = buildCheckPrompt(items, prods.map((p) => p.name).join(", ") || null);
    try {
      const out = await deps.checker.generateJson({ purpose: "image.check", system: prompt.system, user: prompt.user, schemaName: "image_check", schema: CHECK_SCHEMA, images });
      callIds = await recordAiCalls(db, job, out.calls, { kind: "image", id: imageId });
      result = parseCheck(items, out.data);
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      callIds = await recordAiCalls(db, job, err.calls, { kind: "image", id: imageId });
      rateLimited = err.kind === "rate_limited";
      result = { status: "error", checks: {}, summary: rateLimited ? "검사 요청 한도에 걸려 검사하지 못했습니다." : "AI 검사 호출에 실패했습니다." };
    }
  }
  const reviewId = await db.transaction(async (tx) => {
    await assertJobCurrent(tx, job);
    if (existing) await tx.update(schema.imageReviews).set({ supersededAt: new Date() }).where(and(eq(schema.imageReviews.id, existing.id), isNull(schema.imageReviews.supersededAt)));
    const [row] = await tx
      .insert(schema.imageReviews)
      .values({
        projectId: job.projectId,
        imageId,
        imageSha256: img.blobSha256!,
        rulesVersion: CHECK_RULES_VERSION,
        model: deps.checker?.model ?? null,
        status: result.status,
        checks: result.checks,
        summary: result.summary,
        aiCallId: callIds.at(-1) ?? null,
      })
      .returning({ id: schema.imageReviews.id });
    await tx.insert(schema.jobSteps).values({ jobId: job.id, projectId: job.projectId, stepKey: `check:${imageId}:${row!.id}`, status: "done", resultRef: row!.id });
    return row!.id;
  });
  // 429는 error를 체크포인트로 남기고 waiting_retry(F-26)
  if (rateLimited) throw new JobFailure("rate_limited", "AI 검사 요청 한도에 걸렸습니다. 저장된 이미지 작업을 재개하세요.", "rate_limited");
  return { status: result.status, reviewId, items, checks: result.checks };
}
