import { and, eq, inArray, isNull, desc } from "drizzle-orm";
import { schema, type DbOrTx } from "@crm/db";
import {
  flattenSlots,
  type EngineSnapshot,
  type FlatSlot,
  type InvalidationSnapshot,
  type PodTemplate,
  type ReferenceKey,
  type Stage,
  canonicalHash,
  featureGateProblems,
  isOrderStageSkipped,
  type GateProduct,
  isStage,
  referencesKeyHash,
  renderFingerprint,
} from "@crm/domain";
import type { ProjectRow } from "./project-tx.js";

export interface ProjectState {
  project: ProjectRow;
  podVersion: number;
  pods: PodTemplate[];
  slots: FlatSlot[];
  podContentHash: string;
  products: (typeof schema.products.$inferSelect)[];
  productRefKeys: Record<string, ReferenceKey[]>;
  productFeatureHashes: Record<string, string | null>;
  podStyleRefKeys: Record<string, ReferenceKey[]>;
  /** 활성 제품 레퍼런스 행 */
  productRefs: (typeof schema.productReferences.$inferSelect)[];
  /** 활성 POD 연출 레퍼런스 행 */
  podStyleRefs: (typeof schema.podStyleReferences.$inferSelect)[];
  /** 제품의 초안·확정본 특징 세트(id → 행) */
  featureSets: Map<string, typeof schema.productFeatureSets.$inferSelect>;
  generations: Partial<Record<Stage, typeof schema.generations.$inferSelect & { variants: (typeof schema.variants.$inferSelect)[] }>>;
  selections: Partial<Record<Stage, typeof schema.selections.$inferSelect>>;
  images: (typeof schema.images.$inferSelect)[];
}

/** 프로젝트의 현재 상태를 한 번에 읽습니다(판정·지문·무효화 계산의 입력). */
export async function loadProjectState(tx: DbOrTx, project: ProjectRow): Promise<ProjectState> {
  const pid = project.id;
  const [podRow] = await tx
    .select()
    .from(schema.podStructureVersions)
    .where(and(eq(schema.podStructureVersions.projectId, pid), eq(schema.podStructureVersions.version, project.currentPodVersion ?? -1)));
  const products = await tx.select().from(schema.products).where(eq(schema.products.projectId, pid)).orderBy(schema.products.ordinal);
  const refs = await tx
    .select()
    .from(schema.productReferences)
    .where(and(eq(schema.productReferences.projectId, pid), isNull(schema.productReferences.removedAt)));
  const setIds = products.flatMap((p) => [p.confirmedFeatureSetId, p.draftFeatureSetId]).filter((x): x is string => !!x);
  const featureSets = setIds.length ? await tx.select().from(schema.productFeatureSets).where(inArray(schema.productFeatureSets.id, setIds)) : [];
  refs.sort((a, b) => a.ordinal - b.ordinal);
  const styleRefs = await tx
    .select()
    .from(schema.podStyleReferences)
    .where(and(eq(schema.podStyleReferences.projectId, pid), isNull(schema.podStyleReferences.removedAt)));
  const gens = await tx
    .select()
    .from(schema.generations)
    .where(and(eq(schema.generations.projectId, pid), isNull(schema.generations.archivedAt)));
  const genIds = gens.map((g) => g.id);
  const vars = genIds.length
    ? await tx
        .select()
        .from(schema.variants)
        .where(and(inArray(schema.variants.generationId, genIds), isNull(schema.variants.replacedAt)))
        .orderBy(schema.variants.position)
    : [];
  const sels = await tx
    .select()
    .from(schema.selections)
    .where(and(eq(schema.selections.projectId, pid), isNull(schema.selections.revokedAt)));
  const variantIds = vars.map((v) => v.id);
  const imgs = variantIds.length
    ? await tx
        .select()
        .from(schema.images)
        .where(and(inArray(schema.images.variantId, variantIds), isNull(schema.images.supersededAt)))
    : [];

  const productRefKeys: Record<string, ReferenceKey[]> = {};
  for (const p of products) productRefKeys[p.id] = [];
  for (const r of refs) productRefKeys[r.productId]?.push([r.id, r.blobSha256, r.role]);
  const productFeatureHashes: Record<string, string | null> = {};
  for (const p of products) productFeatureHashes[p.id] = featureSets.find((f) => f.id === p.confirmedFeatureSetId)?.valuesHash ?? null;
  const podStyleRefKeys: Record<string, ReferenceKey[]> = {};
  for (const r of styleRefs) (podStyleRefKeys[r.podId] ??= []).push([r.id, r.blobSha256]);

  const generations: ProjectState["generations"] = {};
  for (const g of gens) if (isStage(g.stage)) generations[g.stage] = { ...g, variants: vars.filter((v) => v.generationId === g.id) };
  const selections: ProjectState["selections"] = {};
  for (const s of sels) if (isStage(s.stage)) selections[s.stage] = s;

  return {
    project,
    podVersion: podRow?.version ?? 0,
    pods: (podRow?.pods ?? []) as PodTemplate[],
    // 저장된 slots는 기록용입니다. 기본 길이 규칙이 바뀌어도 기존 프로젝트가 따르도록 POD 구조에서 다시 펼칩니다.
    slots: podRow ? flattenSlots(podRow.pods as PodTemplate[], project.sourceLocale) : [],
    podContentHash: podRow?.contentHash ?? "",
    products,
    productRefKeys,
    productFeatureHashes,
    podStyleRefKeys,
    productRefs: refs,
    podStyleRefs: styleRefs.sort((a, b) => a.ordinal - b.ordinal),
    featureSets: new Map(featureSets.map((f) => [f.id, f])),
    generations,
    selections,
    images: imgs,
  };
}

/** 이미지 생성 게이트 입력(R-04 5번, F-10 2번) */
export function gateProducts(state: ProjectState): GateProduct[] {
  return state.products.map((p) => {
    const refs = state.productRefs.filter((r) => r.productId === p.id);
    const confirmed = p.confirmedFeatureSetId ? state.featureSets.get(p.confirmedFeatureSetId) : undefined;
    const draft = p.draftFeatureSetId ? state.featureSets.get(p.draftFeatureSetId) : undefined;
    return {
      key: p.key,
      name: p.name,
      productRefCount: refs.filter((r) => r.role === "product").length,
      refCount: refs.length,
      refsKeyHash: referencesKeyHash(state.productRefKeys[p.id] ?? []),
      confirmed: confirmed ? { valuesHash: confirmed.valuesHash, referencesKeyHash: confirmed.referencesKeyHash } : null,
      draft: draft ? { valuesHash: draft.valuesHash } : null,
    };
  });
}

export function imageGateProblems(state: ProjectState): string[] {
  return featureGateProblems(state.pods, state.slots, gateProducts(state));
}

/** pod_id → 연결된 제품 id(POD 구조는 제품 key로 연결) */
export function podProductIds(state: ProjectState): Record<string, string[]> {
  const byKey = new Map(state.products.map((p) => [p.key, p.id]));
  const out: Record<string, string[]> = {};
  for (const pod of state.pods) out[pod.id] = pod.products.map((k) => byKey.get(k)).filter((x): x is string => !!x);
  return out;
}

/** 이미지 1장의 기대 렌더 지문(§3) */
export function expectedRenderFingerprint(
  state: ProjectState,
  variantPayload: Record<string, unknown>,
  slotKey: string,
  regenerationReason: string | null,
): string {
  const slot = state.slots.find((s) => s.slot_key === slotKey);
  const podId = slot?.pod_id ?? "";
  const spec = ((variantPayload.slots ?? {}) as Record<string, unknown>)[slotKey] ?? null;
  const productIds = podProductIds(state)[podId] ?? [];
  return renderFingerprint({
    slotSpecHash: canonicalHash(spec),
    products: productIds.map((id) => ({
      productId: id,
      referencesKeyHash: referencesKeyHash(state.productRefKeys[id] ?? []),
      featuresValuesHash: state.productFeatureHashes[id] ?? null,
    })),
    podStyleRefKeys: state.podStyleRefKeys[podId] ?? [],
    regenerationReason,
  });
}

export function toEngineSnapshot(state: ProjectState): EngineSnapshot {
  const imageGen = state.generations.image;
  const images: EngineSnapshot["images"] = [];
  if (imageGen) {
    for (const img of state.images) {
      const variant = imageGen.variants.find((v) => v.id === img.variantId);
      if (!variant) continue;
      images.push({
        variantId: variant.id,
        slotKey: img.slotKey,
        done: img.status === "done" && !!img.blobSha256,
        fresh:
          img.status === "done" &&
          img.renderFingerprint === expectedRenderFingerprint(state, variant.payload as Record<string, unknown>, img.slotKey, img.regenerationReason),
      });
    }
  }
  const generations: EngineSnapshot["generations"] = {};
  for (const [stage, g] of Object.entries(state.generations) as [Stage, NonNullable<ProjectState["generations"][Stage]>][]) {
    generations[stage] = {
      id: g.id,
      status: g.status as never,
      dependsOn: g.dependsOn,
      variants: g.variants.map((v) => ({ id: v.id, payloadHash: v.payloadHash })),
    };
  }
  const selections: EngineSnapshot["selections"] = {};
  for (const [stage, s] of Object.entries(state.selections) as [Stage, NonNullable<ProjectState["selections"][Stage]>][]) {
    selections[stage] = {
      id: s.id,
      generationId: s.generationId,
      variantId: s.variantId,
      dependsOn: s.dependsOn,
      variantPayloadHash: s.variantPayloadHash,
      auto: s.auto,
    };
  }
  return {
    fingerprint: {
      briefHash: state.project.briefHash,
      podContentHash: state.podContentHash,
      imageMode: state.project.imageMode,
      sourceLocale: state.project.sourceLocale,
      baseLocale: state.project.baseLocale,
      podStyleRefKeys: state.podStyleRefKeys,
    },
    orderSkipped: isOrderStageSkipped(state.pods),
    generations,
    selections,
    imageSlotKeys: state.slots.filter((s) => s.kind === "image").map((s) => s.slot_key),
    images,
  };
}

/** 무효화 판단용 스냅샷(조립·번역·확인·승인까지) */
export async function loadInvalidationSnapshot(tx: DbOrTx, state: ProjectState): Promise<InvalidationSnapshot> {
  const pid = state.project.id;
  const [asm] = await tx
    .select()
    .from(schema.assemblies)
    .where(and(eq(schema.assemblies.projectId, pid), isNull(schema.assemblies.resetAt)));
  const asmSlots = asm
    ? await tx
        .select({ slotKey: schema.assemblySlots.slotKey, imageId: schema.assemblySlots.imageId })
        .from(schema.assemblySlots)
        .where(and(eq(schema.assemblySlots.assemblyId, asm.id), eq(schema.assemblySlots.kind, "image")))
    : [];
  const trs = await tx
    .select()
    .from(schema.translations)
    .where(and(eq(schema.translations.projectId, pid), isNull(schema.translations.archivedAt)));
  const confs = trs.length
    ? await tx
        .select()
        .from(schema.translationConfirmations)
        .where(and(inArray(schema.translationConfirmations.translationId, trs.map((t) => t.id)), isNull(schema.translationConfirmations.revokedAt)))
    : [];
  const acks = await tx
    .select()
    .from(schema.acknowledgements)
    .where(and(eq(schema.acknowledgements.projectId, pid), isNull(schema.acknowledgements.revokedAt)));
  const readability = asm
    ? await tx
        .select()
        .from(schema.readabilityChecks)
        .where(and(eq(schema.readabilityChecks.assemblyId, asm.id), isNull(schema.readabilityChecks.supersededAt)))
    : [];
  const imageIds = state.images.map((i) => i.id);
  const reviews = imageIds.length
    ? await tx
        .select()
        .from(schema.imageReviews)
        .where(and(inArray(schema.imageReviews.imageId, imageIds), isNull(schema.imageReviews.supersededAt)))
    : [];
  const pendingJobs = await tx
    .select({ id: schema.jobs.id, stage: schema.jobs.stage })
    .from(schema.jobs)
    .where(and(eq(schema.jobs.projectId, pid), inArray(schema.jobs.status, ["waiting_retry", "failed"])));
  const [final] = await tx
    .select({ id: schema.finalApprovals.id })
    .from(schema.finalApprovals)
    .where(and(eq(schema.finalApprovals.projectId, pid), isNull(schema.finalApprovals.invalidatedAt)))
    .orderBy(desc(schema.finalApprovals.at))
    .limit(1);

  const slotPod = new Map(state.slots.map((s) => [s.slot_key, s.pod_id]));
  const generations: InvalidationSnapshot["generations"] = {};
  for (const [stage, g] of Object.entries(state.generations)) generations[stage as Stage] = g!.id;
  const selections: InvalidationSnapshot["selections"] = {};
  for (const [stage, s] of Object.entries(state.selections)) selections[stage as Stage] = { id: s!.id, variantId: s!.variantId };

  return {
    generations,
    selections,
    images: state.images
      .filter((i) => i.variantId)
      .map((i) => ({ id: i.id, variantId: i.variantId!, slotKey: i.slotKey, podId: slotPod.get(i.slotKey) ?? "" })),
    podProducts: podProductIds(state),
    assembly: asm ? { id: asm.id, imageSlots: asmSlots } : null,
    translations: trs.map((t) => ({ locale: t.locale, confirmationId: confs.find((c) => c.translationId === t.id)?.id ?? null })),
    acknowledgements: acks.map((a) => ({ id: a.id, targetKind: a.targetKind, targetRef: a.targetRef })),
    readability: readability.map((r) => ({ id: r.id, podId: r.podId })),
    imageReviews: reviews.map((r) => ({ id: r.id, imageId: r.imageId })),
    pendingJobs: pendingJobs.map((j) => ({ id: j.id, stage: isStage(j.stage) ? j.stage : null })),
    finalApprovalId: final?.id ?? null,
  };
}
