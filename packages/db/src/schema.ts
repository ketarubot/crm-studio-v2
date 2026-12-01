/**
 * 데이터 모델(docs/01-data-model.md)을 그대로 옮긴 스키마입니다.
 * 추가만 하는 테이블과 "닫힘 1회" 규칙은 migrations/0001_guards.sql의 트리거가 강제합니다.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const at = () => ts("at").notNull().defaultNow();
const projectRef = () => uuid("project_id").notNull().references(() => projects.id);

// ───────────────────────── 계정 ─────────────────────────

export const users = pgTable("users", {
  id: id(),
  nickname: text("nickname").notNull(),
  nicknameKey: text("nickname_key").notNull().unique(),
  legacyEmail: text("legacy_email").unique(),
  passwordHash: text("password_hash").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: bytea("token_hash").notNull().unique(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expires_idx").on(t.expiresAt)],
);

export const rateLimitHits = pgTable("rate_limit_hits", { bucket: text("bucket").notNull(), at: at() }, (t) => [
  index("rate_limit_bucket_idx").on(t.bucket, t.at),
]);

export const rubrics = pgTable(
  "rubrics",
  {
    id: id(),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    name: text("name").notNull(),
    presetKey: text("preset_key"),
    currentVersion: integer("current_version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    archivedAt: ts("archived_at"),
  },
  (t) => [index("rubrics_owner_idx").on(t.ownerId)],
);

export const rubricVersions = pgTable(
  "rubric_versions",
  {
    rubricId: uuid("rubric_id").notNull().references(() => rubrics.id),
    version: integer("version").notNull(),
    scope: text("scope").array().notNull(),
    criteria: jsonb("criteria").notNull(),
    contentHash: text("content_hash").notNull(),
    at: at(),
  },
  (t) => [primaryKey({ columns: [t.rubricId, t.version] })],
);

export const blobs = pgTable("blobs", {
  sha256: text("sha256").primaryKey(),
  size: integer("size").notNull(),
  mime: text("mime").notNull(),
  width: integer("width"),
  height: integer("height"),
  storageKey: text("storage_key").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

// ───────────────────────── 프로젝트 ─────────────────────────

export const projects = pgTable(
  "projects",
  {
    id: id(),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    schemaVersion: integer("schema_version").notNull().default(2),
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    sourceLocale: text("source_locale").notNull(),
    baseLocale: text("base_locale").notNull(),
    targetLocales: text("target_locales").array().notNull().default(sql`'{}'::text[]`),
    scoring: jsonb("scoring").notNull(),
    imageMode: text("image_mode").notNull().default("generative"),
    ragMode: text("rag_mode").notNull().default("off"),
    brief: jsonb("brief").notNull(),
    briefHash: text("brief_hash").notNull(),
    currentPodVersion: integer("current_pod_version"),
    generationFeedback: text("generation_feedback"),
    listStage: text("list_stage").notNull().default("setup"),
    listStatus: text("list_status").notNull().default("idle"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("projects_owner_updated_idx").on(t.ownerId, t.updatedAt.desc())],
);

export const aiCalls = pgTable(
  "ai_calls",
  {
    id: id(),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    projectId: uuid("project_id").references(() => projects.id),
    jobId: uuid("job_id"),
    purpose: text("purpose").notNull(),
    targetKind: text("target_kind"),
    targetId: uuid("target_id"),
    attempt: jsonb("attempt"),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    promptSha256: text("prompt_sha256").notNull(),
    responseId: text("response_id"),
    usage: jsonb("usage"),
    outcome: text("outcome").notNull(),
    errorCode: text("error_code"),
    durationMs: integer("duration_ms"),
    at: at(),
  },
  (t) => [
    index("ai_calls_project_idx").on(t.projectId, t.at),
    index("ai_calls_target_idx").on(t.targetKind, t.targetId),
    index("ai_calls_owner_idx").on(t.ownerId, t.at),
    index("ai_calls_response_idx").on(t.responseId),
    check("ai_calls_outcome_chk", sql`${t.outcome} in ('ok','invalid','rate_limited','provider_error','timeout')`),
  ],
);

export const projectSources = pgTable("project_sources", {
  id: id(),
  projectId: projectRef(),
  kind: text("kind").notNull(),
  url: text("url"),
  fetchedAt: ts("fetched_at"),
  robotsCheckedAt: ts("robots_checked_at"),
  contentHash: text("content_hash"),
  aiCallIds: uuid("ai_call_ids").array(),
  /** URL 수집으로 만든 프로젝트면 그 수집 기록 */
  collectionId: uuid("collection_id").references(() => sourceCollections.id),
  at: at(),
});

/**
 * URL 수집 결과(R-03, 12단계 3b에서 추가). 프로젝트를 만들기 전 계정 단위 기록이며 추가만 합니다.
 * 초안(draft)은 편집 화면을 채우는 데만 쓰고, 사람이 확정해 프로젝트를 만들면 project_sources가 이 행을 가리킵니다.
 */
export const sourceCollections = pgTable(
  "source_collections",
  {
    id: id(),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    url: text("url").notNull(),
    finalUrl: text("final_url").notNull(),
    title: text("title").notNull(),
    fetchedAt: ts("fetched_at").notNull(),
    robotsCheckedAt: ts("robots_checked_at").notNull(),
    contentHash: text("content_hash").notNull(),
    draft: jsonb("draft").notNull(),
    imageCandidates: jsonb("image_candidates").notNull(),
    aiCallIds: uuid("ai_call_ids").array().notNull(),
    at: at(),
  },
  (t) => [index("source_collections_owner_idx").on(t.ownerId, t.at)],
);

export const podStructureVersions = pgTable(
  "pod_structure_versions",
  {
    projectId: projectRef(),
    version: integer("version").notNull(),
    pods: jsonb("pods").notNull(),
    slots: jsonb("slots").notNull(),
    contentHash: text("content_hash").notNull(),
    baseTranslation: jsonb("base_translation"),
    at: at(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.version] })],
);

export const podStyleReferences = pgTable(
  "pod_style_references",
  {
    id: id(),
    projectId: projectRef(),
    podId: text("pod_id").notNull(),
    blobSha256: text("blob_sha256").notNull().references(() => blobs.sha256),
    name: text("name").notNull(),
    qualityWarnings: jsonb("quality_warnings").notNull().default(sql`'[]'::jsonb`),
    ordinal: integer("ordinal").notNull(),
    addedAt: ts("added_at").notNull().defaultNow(),
    removedAt: ts("removed_at"),
  },
  (t) => [
    uniqueIndex("pod_style_refs_active_uq").on(t.projectId, t.podId, t.blobSha256).where(sql`${t.removedAt} is null`),
  ],
);

// ───────────────────────── 제품 ─────────────────────────

export const products = pgTable(
  "products",
  {
    id: id(),
    projectId: projectRef(),
    key: text("key").notNull(),
    ordinal: integer("ordinal").notNull(),
    name: text("name").notNull(),
    category: text("category").notNull(),
    draftFeatureSetId: uuid("draft_feature_set_id"),
    confirmedFeatureSetId: uuid("confirmed_feature_set_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("products_id_project_uq").on(t.id, t.projectId),
    unique("products_project_ordinal_uq").on(t.projectId, t.ordinal),
    unique("products_project_key_uq").on(t.projectId, t.key),
  ],
);

export const productReferences = pgTable(
  "product_references",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    productId: uuid("product_id").notNull(),
    blobSha256: text("blob_sha256").notNull().references(() => blobs.sha256),
    name: text("name").notNull(),
    role: text("role").notNull().default("product"),
    qualityWarnings: jsonb("quality_warnings").notNull().default(sql`'[]'::jsonb`),
    ordinal: integer("ordinal").notNull(),
    addedAt: ts("added_at").notNull().defaultNow(),
    removedAt: ts("removed_at"),
  },
  (t) => [
    foreignKey({ columns: [t.productId, t.projectId], foreignColumns: [products.id, products.projectId] }),
    uniqueIndex("product_refs_active_uq").on(t.productId, t.blobSha256).where(sql`${t.removedAt} is null`),
    check("product_refs_role_chk", sql`${t.role} in ('product','color','style')`),
  ],
);

export const productFeatureSets = pgTable(
  "product_feature_sets",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    productId: uuid("product_id").notNull(),
    phase: text("phase").notNull(),
    fields: jsonb("fields").notNull(),
    uncertainties: text("uncertainties"),
    referencesKey: jsonb("references_key").notNull(),
    referencesKeyHash: text("references_key_hash").notNull(),
    valuesHash: text("values_hash").notNull(),
    parentId: uuid("parent_id"),
    aiCallId: uuid("ai_call_id"),
    editedFields: text("edited_fields").array(),
    actorUserId: uuid("actor_user_id"),
    at: at(),
  },
  (t) => [
    foreignKey({ columns: [t.productId, t.projectId], foreignColumns: [products.id, products.projectId] }),
    index("feature_sets_product_idx").on(t.productId, t.at),
    check("feature_sets_phase_chk", sql`${t.phase} in ('fields','filled','confirmed')`),
  ],
);

// ───────────────────────── 단계 엔진 ─────────────────────────

export const generations = pgTable(
  "generations",
  {
    id: id(),
    projectId: projectRef(),
    stage: text("stage").notNull(),
    round: integer("round").notNull(),
    status: text("status").notNull(),
    dependsOn: text("depends_on").notNull(),
    podVersion: integer("pod_version").notNull(),
    parentGenerationId: uuid("parent_generation_id"),
    context: jsonb("context").notNull().default(sql`'{}'::jsonb`),
    diversity: jsonb("diversity"),
    rag: jsonb("rag"),
    timing: jsonb("timing"),
    createdAt: ts("created_at").notNull().defaultNow(),
    completedAt: ts("completed_at"),
    archivedAt: ts("archived_at"),
    archivedReason: text("archived_reason"),
  },
  (t) => [
    unique("generations_id_project_uq").on(t.id, t.projectId),
    uniqueIndex("generations_current_uq").on(t.projectId, t.stage).where(sql`${t.archivedAt} is null`),
    index("generations_round_idx").on(t.projectId, t.stage, t.round),
    check("generations_status_chk", sql`${t.status} in ('running','designed','completed','failed','waiting_retry')`),
  ],
);

export const variants = pgTable(
  "variants",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    generationId: uuid("generation_id").notNull(),
    position: integer("position").notNull(),
    title: text("title").notNull(),
    strategy: text("strategy").notNull(),
    reason: text("reason").notNull(),
    payload: jsonb("payload").notNull(),
    payloadHash: text("payload_hash").notNull(),
    editedFromId: uuid("edited_from_id"),
    editedSlots: text("edited_slots").array(),
    aiCallId: uuid("ai_call_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    replacedAt: ts("replaced_at"),
  },
  (t) => [
    unique("variants_id_project_uq").on(t.id, t.projectId),
    foreignKey({ columns: [t.generationId, t.projectId], foreignColumns: [generations.id, generations.projectId] }),
    uniqueIndex("variants_current_uq").on(t.generationId, t.position).where(sql`${t.replacedAt} is null`),
  ],
);

export const assemblies = pgTable(
  "assemblies",
  {
    id: id(),
    projectId: projectRef(),
    selectionIds: jsonb("selection_ids").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    resetAt: ts("reset_at"),
    resetReason: text("reset_reason"),
  },
  (t) => [
    unique("assemblies_id_project_uq").on(t.id, t.projectId),
    uniqueIndex("assemblies_current_uq").on(t.projectId).where(sql`${t.resetAt} is null`),
  ],
);

export const images = pgTable(
  "images",
  {
    id: id(),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    variantId: uuid("variant_id"),
    assemblyId: uuid("assembly_id"),
    slotKey: text("slot_key").notNull(),
    version: integer("version").notNull(),
    status: text("status").notNull(),
    blobSha256: text("blob_sha256").references(() => blobs.sha256),
    renderFingerprint: text("render_fingerprint").notNull(),
    promptText: text("prompt_text"),
    sceneSpec: jsonb("scene_spec"),
    referenceSet: jsonb("reference_set"),
    regenerationReason: text("regeneration_reason"),
    autoRegenerations: integer("auto_regenerations").notNull().default(0),
    aiCallId: uuid("ai_call_id"),
    durationMs: integer("duration_ms"),
    createdAt: ts("created_at").notNull().defaultNow(),
    supersededAt: ts("superseded_at"),
    supersededBy: uuid("superseded_by"),
  },
  (t) => [
    unique("images_id_project_uq").on(t.id, t.projectId),
    foreignKey({ columns: [t.variantId, t.projectId], foreignColumns: [variants.id, variants.projectId] }),
    foreignKey({ columns: [t.assemblyId, t.projectId], foreignColumns: [assemblies.id, assemblies.projectId] }),
    check("images_owner_chk", sql`(${t.variantId} is null) <> (${t.assemblyId} is null)`),
    check("images_status_chk", sql`${t.status} in ('pending','running','done','failed','waiting_retry','stale')`),
    uniqueIndex("images_variant_current_uq")
      .on(t.variantId, t.slotKey)
      .where(sql`${t.supersededAt} is null and ${t.variantId} is not null`),
    uniqueIndex("images_assembly_current_uq")
      .on(t.assemblyId, t.slotKey)
      .where(sql`${t.supersededAt} is null and ${t.assemblyId} is not null`),
    index("images_project_status_idx").on(t.projectId, t.status),
  ],
);

export const imageReviews = pgTable(
  "image_reviews",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    imageId: uuid("image_id").notNull(),
    imageSha256: text("image_sha256").notNull(),
    rulesVersion: text("rules_version").notNull(),
    model: text("model"),
    status: text("status").notNull(),
    checks: jsonb("checks"),
    summary: text("summary"),
    aiCallId: uuid("ai_call_id"),
    at: at(),
    supersededAt: ts("superseded_at"),
  },
  (t) => [
    foreignKey({ columns: [t.imageId, t.projectId], foreignColumns: [images.id, images.projectId] }),
    uniqueIndex("image_reviews_current_uq").on(t.imageId).where(sql`${t.supersededAt} is null`),
    check("image_reviews_status_chk", sql`${t.status} in ('pass','fail','uncertain','error')`),
  ],
);

export const selections = pgTable(
  "selections",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    stage: text("stage").notNull(),
    generationId: uuid("generation_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    dependsOn: text("depends_on").notNull(),
    variantPayloadHash: text("variant_payload_hash").notNull(),
    auto: boolean("auto").notNull().default(false),
    reviewerName: text("reviewer_name").notNull(),
    note: text("note").notNull(),
    actorUserId: uuid("actor_user_id"),
    at: at(),
    revokedAt: ts("revoked_at"),
    revokedReason: text("revoked_reason"),
  },
  (t) => [
    foreignKey({ columns: [t.generationId, t.projectId], foreignColumns: [generations.id, generations.projectId] }),
    foreignKey({ columns: [t.variantId, t.projectId], foreignColumns: [variants.id, variants.projectId] }),
    uniqueIndex("selections_current_uq").on(t.projectId, t.stage).where(sql`${t.revokedAt} is null`),
  ],
);

export const feedback = pgTable(
  "feedback",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    stage: text("stage").notNull(),
    generationId: uuid("generation_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    verdict: text("verdict").notNull(),
    keep: text("keep"),
    change: text("change"),
    avoid: text("avoid"),
    reviewerName: text("reviewer_name").notNull(),
    actorUserId: uuid("actor_user_id"),
    at: at(),
  },
  (t) => [
    foreignKey({ columns: [t.variantId, t.projectId], foreignColumns: [variants.id, variants.projectId] }),
    index("feedback_variant_idx").on(t.generationId, t.variantId, t.at.desc()),
    check("feedback_verdict_chk", sql`${t.verdict} in ('keep','revise','reject')`),
  ],
);

// ───────────────────────── 조립 ─────────────────────────

export const assemblyPods = pgTable(
  "assembly_pods",
  {
    assemblyId: uuid("assembly_id").notNull(),
    projectId: uuid("project_id").notNull(),
    podId: text("pod_id").notNull(),
    position: integer("position").notNull(),
    mode: text("mode").notNull().default("grid"),
    layout: text("layout").notNull(),
    overlay: jsonb("overlay"),
    freeLayers: jsonb("free_layers"),
    altText: text("alt_text"),
    links: jsonb("links"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.assemblyId, t.podId] }),
    foreignKey({ columns: [t.assemblyId, t.projectId], foreignColumns: [assemblies.id, assemblies.projectId] }),
  ],
);

export const assemblySlots = pgTable(
  "assembly_slots",
  {
    assemblyId: uuid("assembly_id").notNull(),
    projectId: uuid("project_id").notNull(),
    slotKey: text("slot_key").notNull(),
    kind: text("kind").notNull(),
    text: text("text"),
    originalText: text("original_text"),
    fromVariantId: uuid("from_variant_id"),
    imageId: uuid("image_id"),
    uploadBlobSha256: text("upload_blob_sha256").references(() => blobs.sha256),
    originalImageId: uuid("original_image_id"),
    crop: jsonb("crop"),
    widthPct: integer("width_pct"),
    edited: boolean("edited").notNull().default(false),
    policyIssues: jsonb("policy_issues"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.assemblyId, t.slotKey] }),
    foreignKey({ columns: [t.assemblyId, t.projectId], foreignColumns: [assemblies.id, assemblies.projectId] }),
    check("assembly_slots_kind_chk", sql`${t.kind} in ('copy','image')`),
  ],
);

export const assemblyEdits = pgTable(
  "assembly_edits",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    assemblyId: uuid("assembly_id").notNull(),
    target: text("target").notNull(),
    field: text("field").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    actorUserId: uuid("actor_user_id"),
    reviewerName: text("reviewer_name"),
    at: at(),
  },
  (t) => [
    foreignKey({ columns: [t.assemblyId, t.projectId], foreignColumns: [assemblies.id, assemblies.projectId] }),
    index("assembly_edits_idx").on(t.assemblyId, t.at),
  ],
);

export const readabilityChecks = pgTable(
  "readability_checks",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    assemblyId: uuid("assembly_id").notNull(),
    podId: text("pod_id").notNull(),
    locale: text("locale").notNull(),
    kind: text("kind").notNull(),
    inputHash: text("input_hash").notNull(),
    warnings: jsonb("warnings").notNull(),
    aiCallId: uuid("ai_call_id"),
    at: at(),
    supersededAt: ts("superseded_at"),
  },
  (t) => [
    foreignKey({ columns: [t.assemblyId, t.projectId], foreignColumns: [assemblies.id, assemblies.projectId] }),
    uniqueIndex("readability_current_uq").on(t.assemblyId, t.podId, t.locale, t.kind).where(sql`${t.supersededAt} is null`),
  ],
);

export const podRenders = pgTable(
  "pod_renders",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    assemblyId: uuid("assembly_id").notNull(),
    podId: text("pod_id").notNull(),
    locale: text("locale").notNull(),
    inputHash: text("input_hash").notNull(),
    blobSha256: text("blob_sha256").notNull().references(() => blobs.sha256),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    at: at(),
  },
  (t) => [
    foreignKey({ columns: [t.assemblyId, t.projectId], foreignColumns: [assemblies.id, assemblies.projectId] }),
    unique("pod_renders_uq").on(t.assemblyId, t.podId, t.locale, t.inputHash),
  ],
);

// ───────────────────────── 번역 ─────────────────────────

export const translations = pgTable(
  "translations",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    assemblyId: uuid("assembly_id").notNull(),
    locale: text("locale").notNull(),
    status: text("status").notNull(),
    aiFixRounds: integer("ai_fix_rounds").notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
    archivedAt: ts("archived_at"),
  },
  (t) => [
    unique("translations_id_project_uq").on(t.id, t.projectId),
    foreignKey({ columns: [t.assemblyId, t.projectId], foreignColumns: [assemblies.id, assemblies.projectId] }),
    uniqueIndex("translations_current_uq").on(t.projectId, t.locale).where(sql`${t.archivedAt} is null`),
  ],
);

export const translationSegments = pgTable(
  "translation_segments",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    translationId: uuid("translation_id").notNull(),
    slotKey: text("slot_key").notNull(),
    sourceText: text("source_text").notNull(),
    sourceHash: text("source_hash").notNull(),
    text: text("text"),
    status: text("status").notNull(),
    deterministicIssues: jsonb("deterministic_issues").notNull().default(sql`'[]'::jsonb`),
    aiIssues: jsonb("ai_issues").notNull().default(sql`'[]'::jsonb`),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.translationId, t.projectId], foreignColumns: [translations.id, translations.projectId] }),
    unique("translation_segments_uq").on(t.translationId, t.slotKey),
  ],
);

export const translationConfirmations = pgTable(
  "translation_confirmations",
  {
    id: id(),
    projectId: uuid("project_id").notNull(),
    translationId: uuid("translation_id").notNull(),
    locale: text("locale").notNull(),
    contentHash: text("content_hash").notNull(),
    reviewerName: text("reviewer_name").notNull(),
    actorUserId: uuid("actor_user_id"),
    at: at(),
    revokedAt: ts("revoked_at"),
    revokedReason: text("revoked_reason"),
  },
  (t) => [
    foreignKey({ columns: [t.translationId, t.projectId], foreignColumns: [translations.id, translations.projectId] }),
    uniqueIndex("translation_confirmations_current_uq").on(t.translationId).where(sql`${t.revokedAt} is null`),
  ],
);

// ───────────────────────── 채점·확인·승인 ─────────────────────────

export const scores = pgTable(
  "scores",
  {
    id: id(),
    projectId: projectRef(),
    targetKind: text("target_kind").notNull(),
    stage: text("stage"),
    variantId: uuid("variant_id"),
    locale: text("locale"),
    contentHash: text("content_hash").notNull(),
    rubricId: uuid("rubric_id").notNull(),
    rubricVersion: integer("rubric_version").notNull(),
    rubricContentHash: text("rubric_content_hash").notNull(),
    model: text("model").notNull(),
    criteria: jsonb("criteria").notNull(),
    total: numeric("total", { precision: 5, scale: 2 }).notNull(),
    aiCallId: uuid("ai_call_id").notNull(),
    at: at(),
  },
  (t) => [
    foreignKey({ columns: [t.rubricId, t.rubricVersion], foreignColumns: [rubricVersions.rubricId, rubricVersions.version] }),
    index("scores_target_idx").on(t.projectId, t.targetKind, t.variantId),
  ],
);

export const acknowledgements = pgTable(
  "acknowledgements",
  {
    id: id(),
    projectId: projectRef(),
    targetKind: text("target_kind").notNull(),
    targetRef: text("target_ref").notNull(),
    warningHash: text("warning_hash").notNull(),
    reviewerName: text("reviewer_name").notNull(),
    actorUserId: uuid("actor_user_id"),
    note: text("note"),
    at: at(),
    revokedAt: ts("revoked_at"),
    revokedReason: text("revoked_reason"),
  },
  (t) => [
    index("acks_target_idx").on(t.projectId, t.targetKind, t.targetRef),
    check("acks_kind_chk", sql`${t.targetKind} in ('product_check','readability','score','translation')`),
  ],
);

export const finalApprovals = pgTable(
  "final_approvals",
  {
    id: id(),
    projectId: projectRef(),
    reviewerName: text("reviewer_name").notNull(),
    actorUserId: uuid("actor_user_id"),
    checks: jsonb("checks").notNull(),
    acknowledgementIds: uuid("acknowledgement_ids").array().notNull(),
    selectionIds: uuid("selection_ids").array().notNull(),
    imageHashes: jsonb("image_hashes").notNull(),
    contentHashes: jsonb("content_hashes").notNull(),
    at: at(),
    invalidatedAt: ts("invalidated_at"),
    invalidatedReason: text("invalidated_reason"),
  },
  (t) => [uniqueIndex("final_approvals_current_uq").on(t.projectId).where(sql`${t.invalidatedAt} is null`)],
);

// ───────────────────────── 작업 ─────────────────────────

export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    kind: text("kind").notNull(),
    stage: text("stage"),
    operation: text("operation"),
    targets: jsonb("targets"),
    payload: jsonb("payload").notNull().default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("queued"),
    token: uuid("token").notNull().default(sql`uuidv7()`),
    inputFingerprint: text("input_fingerprint").notNull(),
    locksProject: boolean("locks_project").notNull().default(true),
    message: text("message"),
    progress: jsonb("progress"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: ts("lease_expires_at"),
    runAfter: ts("run_after").notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: ts("created_at").notNull().defaultNow(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    unique("jobs_id_project_uq").on(t.id, t.projectId),
    uniqueIndex("jobs_active_locking_uq")
      .on(t.projectId)
      .where(sql`${t.status} in ('queued','running') and ${t.locksProject}`),
    index("jobs_queue_idx").on(t.status, t.runAfter),
    index("jobs_project_idx").on(t.projectId, t.createdAt.desc()),
    check(
      "jobs_status_chk",
      sql`${t.status} in ('queued','running','completed','failed','waiting_retry','cancelled')`,
    ),
    check("jobs_error_len_chk", sql`${t.errorMessage} is null or char_length(${t.errorMessage}) <= 400`),
  ],
);

export const jobSteps = pgTable(
  "job_steps",
  {
    jobId: uuid("job_id").notNull(),
    projectId: uuid("project_id").notNull(),
    stepKey: text("step_key").notNull(),
    status: text("status").notNull(),
    resultRef: text("result_ref"),
    at: at(),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.stepKey] }),
    foreignKey({ columns: [t.jobId, t.projectId], foreignColumns: [jobs.id, jobs.projectId] }),
  ],
);

// ───────────────────────── 감사 로그 ─────────────────────────

export const auditEvents = pgTable(
  "audit_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    projectId: uuid("project_id").references(() => projects.id),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    actorUserId: uuid("actor_user_id"),
    event: text("event").notNull(),
    at: at(),
    payload: jsonb("payload").notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [index("audit_project_idx").on(t.projectId, t.id), index("audit_project_event_idx").on(t.projectId, t.event, t.id)],
);

// ───────── 과거 승인 검색(F-14, 11단계에서 추가) ─────────

/** 같은 소유자의 다른 프로젝트에서 모은 승인(approved)·주의(caution) 문서와 임베딩. 바뀐 문서만 다시 임베딩합니다. */
export const ragDocuments = pgTable(
  "rag_documents",
  {
    id: id(),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    projectId: uuid("project_id").notNull().references(() => projects.id),
    kind: text("kind").notNull(),
    stage: text("stage").notNull(),
    locale: text("locale").notNull(),
    persona: text("persona"),
    sourceRef: text("source_ref").notNull(),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
    embedding: jsonb("embedding"),
    model: text("model"),
    createdAt: ts("created_at").notNull().defaultNow(),
    retiredAt: ts("retired_at"),
  },
  (t) => [
    index("rag_owner_idx").on(t.ownerId, t.stage, t.locale),
    uniqueIndex("rag_active_uq").on(t.ownerId, t.sourceRef, t.contentHash).where(sql`${t.retiredAt} is null`),
    check("rag_kind_chk", sql`${t.kind} in ('approved','caution')`),
  ],
);
