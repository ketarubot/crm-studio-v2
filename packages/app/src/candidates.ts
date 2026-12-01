import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "@crm/db";
import {
  MSG,
  outputSchemaFor,
  buildCandidatePrompt,
  canonicalHash,
  diversityItem,
  isGeneratedCopySlot,
  parseCandidate,
  validateCandidate,
  type Candidate,
  type GenContext,
  type Stage,
} from "@crm/domain";
import { appendAudit } from "./audit.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { invalidate } from "./invalidate.js";
import { isUuid, loadOwnedProject, withProjectMutation } from "./project-tx.js";
import { refreshListStatus } from "./projects.js";
import { loadProjectState, type ProjectState } from "./snapshot.js";
import { ProviderError, type AiCallRecord, type TextModel } from "./ports.js";

interface Actor {
  ownerId: string;
  actorUserId: string;
}

const text1000 = z.string().trim().max(1000, "각 항목은 1000자 이하여야 합니다.").optional();

export const FeedbackSchema = z.object({
  stage: z.enum(["order", "copy", "image"]),
  reviewer: z.string().trim().min(1, MSG.reviewerRequired).max(80, MSG.reviewerTooLong),
  items: z
    .array(z.object({ variant_id: z.string(), verdict: z.enum(["keep", "revise", "reject"]), keep: text1000, change: text1000, avoid: text1000 }))
    .min(1, "저장할 피드백이 없습니다.")
    .max(3, "피드백은 한 번에 3개까지 저장합니다."),
  expected_revision: z.number().int().optional(),
});

/** 후보별 피드백(F-15): 현재 라운드만, 하나라도 틀리면 전체를 저장하지 않음 */
export async function saveFeedback(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = FeedbackSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const gen = state.generations[input.stage];
    if (!gen) throw badRequest(MSG.generationMissing);
    for (const item of input.items) {
      if (!isUuid(item.variant_id) || !gen.variants.some((v) => v.id === item.variant_id)) throw badRequest("현재 라운드의 후보에만 피드백을 남길 수 있습니다.");
    }
    if (new Set(input.items.map((i) => i.variant_id)).size !== input.items.length) throw badRequest("같은 후보의 피드백이 중복되었습니다.");
    const rows = await tx
      .insert(schema.feedback)
      .values(
        input.items.map((i) => ({
          projectId: project.id,
          stage: input.stage,
          generationId: gen.id,
          variantId: i.variant_id,
          verdict: i.verdict,
          keep: i.keep || null,
          change: i.change || null,
          avoid: i.avoid || null,
          reviewerName: input.reviewer,
          actorUserId: actor.actorUserId,
        })),
      )
      .returning({ id: schema.feedback.id });
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "feedback",
      payload: { stage: input.stage, generation_id: gen.id, feedback_ids: rows.map((r) => r.id), verdicts: input.items.map((i) => i.verdict) },
    });
    return rows.map((r) => r.id);
  });
}

/** 라운드 기록(F-16): 현재와 보관된 라운드, 피드백 건수, 소요 시간·호출 수, 이전 라운드 반영 여부, 유사도 리포트 */
export async function listRounds(db: Db, ownerId: string, projectId: string, stage: Stage) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const gens = await db
    .select()
    .from(schema.generations)
    .where(and(eq(schema.generations.projectId, project.id), eq(schema.generations.stage, stage)))
    .orderBy(desc(schema.generations.round));
  const ids = gens.map((g) => g.id);
  if (!ids.length) return [];
  const variants = await db.select().from(schema.variants).where(inArray(schema.variants.generationId, ids)).orderBy(asc(schema.variants.position), asc(schema.variants.createdAt));
  const feedback = await db.select().from(schema.feedback).where(inArray(schema.feedback.generationId, ids)).orderBy(desc(schema.feedback.at));
  const calls = await db
    .select({ targetId: schema.aiCalls.targetId, n: sql<number>`count(*)::int`, invalid: sql<number>`count(*) filter (where ${schema.aiCalls.outcome} <> 'ok')::int` })
    .from(schema.aiCalls)
    .where(and(eq(schema.aiCalls.targetKind, "generation"), inArray(schema.aiCalls.targetId, ids)))
    .groupBy(schema.aiCalls.targetId);
  return gens.map((g) => {
    const ctx = g.context as { feedback_ids?: string[]; generation_feedback?: string | null; auto?: boolean };
    const c = calls.find((x) => x.targetId === g.id);
    return {
      id: g.id,
      round: g.round,
      status: g.status,
      current: !g.archivedAt,
      archived_at: g.archivedAt,
      archived_reason: g.archivedReason,
      created_at: g.createdAt,
      completed_at: g.completedAt,
      timing: g.timing,
      diversity: g.diversity,
      call_count: c?.n ?? 0,
      failed_call_count: c?.invalid ?? 0,
      used_previous_feedback: (ctx.feedback_ids?.length ?? 0) > 0,
      generation_feedback: ctx.generation_feedback ?? null,
      auto: !!ctx.auto,
      variants: variants
        .filter((v) => v.generationId === g.id)
        .map((v) => ({
          id: v.id,
          position: v.position,
          title: v.title,
          strategy: v.strategy,
          reason: v.reason,
          payload: v.payload,
          edited_from_id: v.editedFromId,
          edited_slots: v.editedSlots,
          replaced_at: v.replacedAt,
          feedback: feedback
            .filter((f) => f.variantId === v.id)
            .map((f) => ({ id: f.id, verdict: f.verdict, keep: f.keep, change: f.change, avoid: f.avoid, reviewer: f.reviewerName, at: f.at })),
        })),
      feedback_count: feedback.filter((f) => f.generationId === g.id).length,
    };
  });
}

function genContext(state: ProjectState, stage: Stage, selected: GenContext["selected"] = {}): GenContext {
  const brief = state.project.brief as GenContext["brief"];
  return {
    stage,
    locale: state.project.baseLocale,
    pods: state.pods,
    slots: state.slots,
    products: state.products.map((p) => ({ key: p.key, name: p.name, category: p.category })),
    brief: { ...brief, intensity: brief.intensity ?? "medium" },
    selected,
  };
}

function selectedPayloads(state: ProjectState): GenContext["selected"] {
  const out: GenContext["selected"] = {};
  for (const [s, sel] of Object.entries(state.selections)) {
    const v = state.generations[s as Stage]?.variants.find((x) => x.id === sel!.variantId);
    if (v) out[s as Stage] = v.payload as Record<string, unknown>;
  }
  return out;
}

/** "3안 검증(다양성 제외)": 후보 자체 검증 + 다른 후보와 내용이 같지 않은지 */
function validateInSet(stage: Stage, cand: Candidate, others: { payload: unknown }[], ctx: GenContext): string[] {
  const problems = validateCandidate(cand, ctx);
  const h = canonicalHash(diversityItem(stage, cand));
  if (others.some((o) => canonicalHash(diversityItem(stage, { ...cand, payload: o.payload as Record<string, unknown> })) === h)) problems.push("다른 후보와 내용이 같습니다.");
  return problems;
}

/** 원문이 없는 슬롯과 spec·legal은 단계 안에서 고칠 수 없습니다(F-17). */
function normalizeEditPayload(stage: Stage, payload: Record<string, unknown>, state: ProjectState): { payload: Record<string, unknown>; error?: string } {
  if (stage === "order") return { payload: { order: payload.order } };
  const editable = new Set(state.slots.filter(isGeneratedCopySlot).map((s) => s.slot_key));
  const slots = (payload.slots ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(slots)) if (!editable.has(key)) return { payload, error: `읽기 전용 슬롯은 고칠 수 없습니다: ${key}` };
  return { payload: { subject: payload.subject, slots } };
}

export const EditSchema = z.object({
  stage: z.enum(["order", "copy"]),
  variant_id: z.string(),
  payload: z.record(z.string(), z.unknown()),
  expected_revision: z.number().int().optional(),
});

/**
 * 단계 안 후보 편집(F-17): 검증(다양성 제외)을 통과하면 새 id로 같은 자리에 넣습니다.
 * 선택된 후보를 고치면 선택을 풀고 다음 단계를 무효화합니다.
 */
export async function editCandidate(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = EditSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const state = await loadProjectState(tx, project);
    const gen = state.generations[input.stage];
    const old = gen?.variants.find((v) => v.id === input.variant_id);
    if (!gen || !old) throw notFound(MSG.variantNotFound);
    if (gen.status !== "completed") throw badRequest(MSG.generationNotReady);
    const norm = normalizeEditPayload(input.stage, input.payload, state);
    if (norm.error) throw badRequest(norm.error);
    const cand: Candidate = { title: old.title, strategy: old.strategy, reason: old.reason, payload: norm.payload };
    const problems = validateInSet(input.stage, cand, gen.variants.filter((v) => v.id !== old.id), genContext(state, input.stage));
    if (problems.length) throw badRequest(`수정본이 검증을 통과하지 못했습니다: ${problems.slice(0, 3).join(" / ")}`);
    if (canonicalHash(norm.payload) === old.payloadHash) return { variantId: old.id, changed: false };

    const oldSlots = ((old.payload as { slots?: Record<string, string> }).slots ?? {}) as Record<string, string>;
    const newSlots = ((norm.payload.slots ?? {}) as Record<string, string>) ?? {};
    const editedSlots =
      input.stage === "copy"
        ? [...((old.payload as { subject?: string }).subject !== norm.payload.subject ? ["$subject"] : []), ...Object.keys(newSlots).filter((k) => newSlots[k] !== oldSlots[k])]
        : ["$order"];

    // 선택된 후보였다면 먼저 무효화(선택 취소 + 다음 단계 보관)
    const ops = await invalidate(tx, state, { kind: "candidate_edited", stage: input.stage, variantId: old.id }, actor);
    await tx.update(schema.variants).set({ replacedAt: new Date() }).where(and(eq(schema.variants.id, old.id), isNull(schema.variants.replacedAt)));
    const [created] = await tx
      .insert(schema.variants)
      .values({
        projectId: project.id,
        generationId: gen.id,
        position: old.position,
        title: old.title,
        strategy: old.strategy,
        reason: old.reason,
        payload: norm.payload,
        payloadHash: canonicalHash(norm.payload),
        editedFromId: old.id,
        editedSlots: [...new Set([...(old.editedSlots ?? []), ...editedSlots])],
      })
      .returning({ id: schema.variants.id });
    await appendAudit(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      actorUserId: actor.actorUserId,
      event: "candidate_edited",
      payload: { stage: input.stage, from_variant_id: old.id, variant_id: created!.id, before: old.payload, after: norm.payload, invalidated: ops.map((o) => o.op) },
    });
    await refreshListStatus(tx, project);
    return { variantId: created!.id, changed: true };
  });
}

export const SuggestSchema = z.object({
  stage: z.enum(["order", "copy"]),
  variant_id: z.string(),
  instruction: z.string().trim().min(1, "수정 요청을 입력하세요.").max(1000, "수정 요청은 1000자 이하여야 합니다."),
});

/**
 * AI 수정 제안(F-17): 텍스트 1회 호출, 검증(다양성 제외)을 거쳐 결과만 돌려줍니다. 저장하지 않습니다.
 * 과금된 호출은 결과를 쓰지 않아도 기록합니다.
 */
export async function suggestCandidate(db: Db, model: TextModel | null, actor: Actor, projectId: string, raw: unknown) {
  const input = SuggestSchema.parse(raw);
  if (!model) throw new AppError(503, MSG.providerNotConfigured, "not_configured");
  const project = await loadOwnedProject(db, actor.ownerId, projectId);
  const state = await loadProjectState(db, project);
  const gen = state.generations[input.stage];
  const variant = gen?.variants.find((v) => v.id === input.variant_id);
  if (!gen || !variant) throw notFound(MSG.variantNotFound);
  const ctx = genContext(state, input.stage, selectedPayloads(state));
  const prompt = buildCandidatePrompt(ctx, variant.position, {
    feedback: { previous: variant.payload as Record<string, unknown>, verdict: "revise", change: input.instruction },
    fixes: [`검수자 수정 요청: ${input.instruction}`, "요청과 관련된 부분만 고치고 나머지는 이전 후보를 유지하세요."],
  });

  const record = async (calls: AiCallRecord[]) => {
    if (!calls.length) return;
    await db.insert(schema.aiCalls).values(
      calls.map((c) => ({
        ownerId: actor.ownerId,
        projectId: project.id,
        purpose: `suggest.${input.stage}`,
        targetKind: "variant",
        targetId: variant.id,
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
    );
  };

  let data: unknown;
  let calls: AiCallRecord[];
  try {
    const out = await model.generateJson({ purpose: `suggest.${input.stage}`, system: prompt.system, user: prompt.user, schemaName: `${input.stage}_candidate`, schema: outputSchemaFor(input.stage, ctx.slots) });
    data = out.data;
    calls = out.calls;
  } catch (err) {
    if (err instanceof ProviderError) {
      await record(err.calls);
      throw new AppError(err.kind === "rate_limited" ? 429 : 503, err.message, err.kind);
    }
    throw err;
  }
  const parsed = parseCandidate(input.stage, variant.position, data, ctx.slots);
  const problems = "problems" in parsed ? parsed.problems : validateInSet(input.stage, { ...parsed, title: variant.title, reason: variant.reason }, gen.variants.filter((v) => v.id !== variant.id), ctx);
  if (problems.length && calls.length) ((calls.at(-1)!.outcome = "invalid"), (calls.at(-1)!.errorCode = "validation"));
  await record(calls);
  if (problems.length) throw badRequest(`AI 수정 제안이 검증을 통과하지 못했습니다: ${problems.slice(0, 3).join(" / ")}`);
  return { payload: (parsed as Candidate).payload };
}
