import { eq } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db, type Tx } from "@crm/db";
import {
  ANALYZE_SCHEMA,
  FIELD_PROPOSAL_SCHEMA,
  FeatureDraftSchema,
  MSG,
  buildAnalyzePrompt,
  buildFieldProposalPrompt,
  canonicalHash,
  categoryDefaultFields,
  confirmProblems,
  featureValuesHash,
  mergeAnalysis,
  newFieldId,
  referencesKeyHash,
  validateFields,
  type FeatureField,
  type ReferenceKey,
} from "@crm/domain";
import { appendAudit } from "./audit.js";
import { AppError, badRequest, conflict, notFound } from "./errors.js";
import { invalidate } from "./invalidate.js";
import { isUuid, loadOwnedProject, withProjectMutation, type ProjectRow } from "./project-tx.js";
import { refreshListStatus } from "./projects.js";
import { loadProjectState, type ProjectState } from "./snapshot.js";
import { ProviderError, type AiCallRecord, type BlobStore, type TextModel } from "./ports.js";

interface Actor {
  ownerId: string;
  actorUserId: string;
}

const rev = { expected_revision: z.number().int().optional() };

function productOf(state: ProjectState, productId: string) {
  const p = isUuid(productId) ? state.products.find((x) => x.id === productId) : undefined;
  if (!p) throw notFound("제품을 찾을 수 없습니다.");
  return p;
}

function refsKey(state: ProjectState, productId: string): ReferenceKey[] {
  return [...(state.productRefKeys[productId] ?? [])].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

function draftOf(state: ProjectState, productId: string) {
  const p = productOf(state, productId);
  return p.draftFeatureSetId ? (state.featureSets.get(p.draftFeatureSetId) ?? null) : null;
}

async function recordCalls(db: Db, actor: Actor, projectId: string, productId: string, purpose: string, calls: AiCallRecord[]): Promise<string | null> {
  if (!calls.length) return null;
  const rows = await db
    .insert(schema.aiCalls)
    .values(
      calls.map((c) => ({
        ownerId: actor.ownerId,
        projectId,
        purpose,
        targetKind: "product",
        targetId: productId,
        attempt: c.attempt ?? null,
        provider: c.provider,
        model: c.model,
        promptSha256: c.promptSha256,
        responseId: c.responseId ?? null,
        usage: c.usage ?? null,
        outcome: c.outcome,
        errorCode: c.errorCode ?? null,
        durationMs: c.durationMs ?? null,
      })),
    )
    .returning({ id: schema.aiCalls.id });
  return rows.at(-1)?.id ?? null;
}

/** 새 초안 행을 넣고 제품의 초안 포인터를 옮깁니다(특징 세트는 추가만). */
async function writeDraft(
  tx: Tx,
  project: ProjectRow,
  state: ProjectState,
  productId: string,
  next: { fields: FeatureField[]; uncertainties: string; phase: "fields" | "filled"; aiCallId?: string | null; editedFields?: string[] },
  actorUserId: string,
) {
  const key = refsKey(state, productId);
  const prev = draftOf(state, productId);
  const [row] = await tx
    .insert(schema.productFeatureSets)
    .values({
      projectId: project.id,
      productId,
      phase: next.phase,
      fields: next.fields,
      uncertainties: next.uncertainties || null,
      referencesKey: key,
      referencesKeyHash: referencesKeyHash(key),
      valuesHash: featureValuesHash(next.fields),
      parentId: prev?.id ?? null,
      aiCallId: next.aiCallId ?? null,
      editedFields: next.editedFields ?? null,
      actorUserId,
    })
    .returning();
  await tx.update(schema.products).set({ draftFeatureSetId: row!.id }).where(eq(schema.products.id, productId));
  return row!;
}

const unwrapProvider = (err: unknown): never => {
  if (err instanceof ProviderError) throw new AppError(err.kind === "rate_limited" ? 429 : 503, err.message, err.kind);
  throw err;
};

export const ProposeSchema = z.object({ mode: z.enum(["ai", "category"]), ...rev });

/**
 * 1) 필드 생성(R-04): AI가 제품명·카테고리로 필드를 제안합니다.
 * 모델이 모르는 제품이면 카테고리 기본 필드로 대체합니다. "카테고리 기본 필드로 시작"은 AI를 부르지 않습니다.
 */
export async function proposeFeatureFields(db: Db, model: TextModel | null, actor: Actor, projectId: string, productId: string, raw: unknown) {
  const input = ProposeSchema.parse(raw);
  const project = await loadOwnedProject(db, actor.ownerId, projectId);
  const state = await loadProjectState(db, project);
  const product = productOf(state, productId);
  let fields = categoryDefaultFields(product.category);
  let fallback = input.mode === "category";
  let aiCallId: string | null = null;
  if (input.mode === "ai") {
    if (!model) throw new AppError(503, MSG.providerNotConfigured, "not_configured");
    const prompt = buildFieldProposalPrompt(product);
    let out;
    try {
      out = await model.generateJson({ purpose: "features.fields", system: prompt.system, user: prompt.user, schemaName: "feature_fields", schema: FIELD_PROPOSAL_SCHEMA });
    } catch (err) {
      if (err instanceof ProviderError) await recordCalls(db, actor, project.id, productId, "features.fields", err.calls);
      return unwrapProvider(err);
    }
    aiCallId = await recordCalls(db, actor, project.id, productId, "features.fields", out.calls);
    const r = out.data as { known_product?: boolean; fields?: { label?: unknown }[] };
    const labels = [...new Set((r.fields ?? []).map((f) => String(f.label ?? "").trim()).filter((l) => l && l.length <= 40))].slice(0, 12);
    if (r.known_product && labels.length >= 2) fields = labels.map((label) => ({ id: newFieldId(), label, value: "", status: "empty" as const, source: "ai_proposal" as const }));
    else fallback = true;
  }
  await withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project: locked }) => {
    const fresh = await loadProjectState(tx, locked);
    await writeDraft(tx, locked, fresh, productId, { fields, uncertainties: "", phase: "fields", aiCallId }, actor.actorUserId);
    await refreshListStatus(tx, locked);
  });
  return { fallback };
}

export const SaveDraftSchema = FeatureDraftSchema.extend(rev);

/** 사람이 필드를 추가·삭제·이름 변경·값 수정해 저장(초안 새 행) */
export async function saveFeatureDraft(db: Db, actor: Actor, projectId: string, productId: string, raw: unknown) {
  const input = SaveDraftSchema.parse(raw);
  validateFields(input.fields);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    productOf(state, productId);
    const prev = draftOf(state, productId);
    const prevFields = (prev?.fields ?? []) as FeatureField[];
    const prevById = new Map(prevFields.map((f) => [f.id, f]));
    const edited: string[] = [];
    const fields = input.fields.map((f) => {
      const old = prevById.get(f.id);
      const changed = !old || old.label !== f.label || old.value !== f.value || old.status !== f.status;
      if (changed) edited.push(f.id);
      return changed ? { ...f, source: "human" as const } : f;
    });
    if (prev && canonicalHash({ f: fields, u: input.uncertainties }) === canonicalHash({ f: prevFields, u: prev.uncertainties ?? "" })) return { changed: false };
    const phase = fields.some((f) => f.status !== "empty") ? "filled" : "fields";
    await writeDraft(tx, project, state, productId, { fields, uncertainties: input.uncertainties, phase, editedFields: edited }, actor.actorUserId);
    await refreshListStatus(tx, project);
    return { changed: true };
  });
}

export const AnalyzeSchema = z.object({
  instruction: z.string().trim().max(1000, "수정 요청은 1000자 이하여야 합니다.").optional(),
});

/**
 * 2) 내용 채우기 / 3) AI 수정 요청(R-04): 비전 1회 호출. AI 호출은 잠금 밖에서 하고,
 * 저장할 때 초안이나 레퍼런스가 바뀌었으면 결과를 거부합니다.
 */
export async function analyzeFeatures(db: Db, model: TextModel | null, blobs: BlobStore, actor: Actor, projectId: string, productId: string, raw: unknown) {
  const input = AnalyzeSchema.parse(raw);
  if (!model) throw new AppError(503, MSG.providerNotConfigured, "not_configured");
  const project = await loadOwnedProject(db, actor.ownerId, projectId);
  const state = await loadProjectState(db, project);
  const product = productOf(state, productId);
  const draft = draftOf(state, productId);
  if (!draft) throw badRequest("먼저 특징 필드를 만드세요.");
  const refs = state.productRefs.filter((r) => r.productId === productId);
  if (!refs.length) throw badRequest("제품 레퍼런스 사진을 1장 이상 올리세요.");
  if (input.instruction && draft.phase !== "filled") throw badRequest("특징을 먼저 채운 뒤 수정 요청을 할 수 있습니다.");
  const keyHash = referencesKeyHash(refsKey(state, productId));

  const ordered = [...refs].sort((a, b) => ["product", "color", "style"].indexOf(a.role) - ["product", "color", "style"].indexOf(b.role) || a.ordinal - b.ordinal);
  const images = await Promise.all(
    ordered.map(async (r) => {
      const [blob] = await db.select().from(schema.blobs).where(eq(schema.blobs.sha256, r.blobSha256));
      return { mime: blob!.mime, data: await blobs.get(blob!.storageKey) };
    }),
  );
  const fields = draft.fields as FeatureField[];
  const prompt = buildAnalyzePrompt(product, fields, ordered.map((r) => ({ role: r.role as "product", name: r.name })), {
    ...(input.instruction ? { instruction: input.instruction } : {}),
    uncertainties: draft.uncertainties ?? "",
  });
  const purpose = input.instruction ? "features.revise" : "features.fill";
  let out;
  try {
    out = await model.generateJson({ purpose, system: prompt.system, user: prompt.user, schemaName: "feature_analysis", schema: ANALYZE_SCHEMA, images });
  } catch (err) {
    if (err instanceof ProviderError) await recordCalls(db, actor, project.id, productId, purpose, err.calls);
    return unwrapProvider(err);
  }
  let merged;
  try {
    merged = mergeAnalysis(fields, out.data);
  } catch (err) {
    const last = out.calls.at(-1);
    if (last) ((last.outcome = "invalid"), (last.errorCode = "validation"));
    await recordCalls(db, actor, project.id, productId, purpose, out.calls);
    throw err;
  }
  const aiCallId = await recordCalls(db, actor, project.id, productId, purpose, out.calls);

  return withProjectMutation(db, { ...actor, projectId }, async ({ tx, project: locked }) => {
    const fresh = await loadProjectState(tx, locked);
    const nowDraft = draftOf(fresh, productId);
    if (nowDraft?.id !== draft.id || referencesKeyHash(refsKey(fresh, productId)) !== keyHash) {
      throw conflict("분석하는 동안 레퍼런스나 특징이 바뀌었습니다. 다시 시도하세요.", "features_changed");
    }
    await writeDraft(tx, locked, fresh, productId, { fields: merged.fields, uncertainties: merged.uncertainties, phase: "filled", aiCallId, editedFields: merged.changed }, actor.actorUserId);
    await refreshListStatus(tx, locked);
    return { changed: merged.changed };
  });
}

export const ConfirmSchema = z.object({ ...rev });

/**
 * 4) 확정(R-04): 레퍼런스 키가 초안과 같고, 채워진 필드가 하나 이상이어야 합니다.
 * 값이 이전 확정본과 다르면 그 제품이 들어간 이미지만 무효화합니다.
 */
export async function confirmFeatures(db: Db, actor: Actor, projectId: string, productId: string, raw: unknown) {
  const input = ConfirmSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const product = productOf(state, productId);
    const draft = draftOf(state, productId);
    const currentHash = referencesKeyHash(refsKey(state, productId));
    const problems = confirmProblems(draft ? { fields: draft.fields as FeatureField[], referencesKeyHash: draft.referencesKeyHash } : null, currentHash);
    if (problems.length) throw badRequest(problems.join(" "));
    const prev = product.confirmedFeatureSetId ? state.featureSets.get(product.confirmedFeatureSetId) : undefined;
    if (prev && prev.valuesHash === draft!.valuesHash && prev.referencesKeyHash === draft!.referencesKeyHash) return { changed: false };
    const [row] = await tx
      .insert(schema.productFeatureSets)
      .values({
        projectId: project.id,
        productId,
        phase: "confirmed",
        fields: draft!.fields,
        uncertainties: draft!.uncertainties,
        referencesKey: draft!.referencesKey,
        referencesKeyHash: draft!.referencesKeyHash,
        valuesHash: draft!.valuesHash,
        parentId: draft!.id,
        actorUserId: actor.actorUserId,
      })
      .returning();
    await tx.update(schema.products).set({ confirmedFeatureSetId: row!.id }).where(eq(schema.products.id, productId));
    const valuesChanged = !prev || prev.valuesHash !== draft!.valuesHash;
    const ops = await invalidate(tx, state, { kind: "product_features_confirmed", productId, valuesChanged }, actor);
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: prev ? "product_features_changed" : "product_features_confirmed",
      payload: { product_id: productId, feature_set_id: row!.id, previous_feature_set_id: prev?.id ?? null, values_changed: valuesChanged, invalidated: ops.map((o) => o.op) },
    });
    await refreshListStatus(tx, project);
    return { changed: true, valuesChanged };
  });
}
