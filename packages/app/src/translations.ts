import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db, type Tx } from "@crm/db";
import {
  ACK_REF,
  ISSUE_TYPE_TEXT,
  MAX_AI_FIX_ROUNDS,
  MSG,
  TRANSLATE_SCHEMA,
  VERIFY_SCHEMA,
  buildTranslatePrompt,
  buildVerifyPrompt,
  canonicalHash,
  checkTranslation,
  sha256Hex,
  type Segment,
} from "@crm/domain";
import { appendAudit } from "./audit.js";
import { approvalState } from "./approval.js";
import { currentAssembly, type AssemblyRow } from "./assembly.js";
import { AppError, badRequest, conflict, notFound } from "./errors.js";
import { recordAiCalls, type JobDeps } from "./handlers/common.js";
import { JobFailure } from "./handlers/generate.js";
import { invalidate } from "./invalidate.js";
import { loadOwnedProject, withProjectMutation, type ProjectRow } from "./project-tx.js";
import { refreshListStatus } from "./projects.js";
import { assertJobCurrent, completeJob, enqueueJob, setProgress, type JobRow } from "./queue.js";
import { loadProjectState, type ProjectState } from "./snapshot.js";
import { currentSources, translationContentHash, translationStates } from "./translation-status.js";
import { ProviderError, type AiCallRecord, type BlobStore, type TextModel } from "./ports.js";

interface Actor {
  ownerId: string;
  actorUserId: string;
}

/** 번역 대상 구간: 메일 제목·카피 슬롯(spec·legal 포함)·자유 배치 alt */
async function sourceSegments(tx: Tx | Db, state: ProjectState, asm: AssemblyRow): Promise<Segment[]> {
  const sources = await currentSources(tx, asm);
  return Object.entries(sources).map(([slotKey, text]) => {
    const slot = state.slots.find((s) => s.slot_key === slotKey);
    return {
      id: slotKey,
      slot_key: slotKey,
      role: slotKey === "$subject" ? "subject" : slotKey.endsWith("/$alt") ? "alt" : (slot?.role ?? "body"),
      source: text,
      text: "",
      ...(slot?.max_length && slot.role !== "legal" && slot.role !== "spec" ? { max_length: slot.max_length } : slotKey === "$subject" ? { max_length: 150 } : {}),
    };
  });
}

function glossary(state: ProjectState): string[] {
  return [...new Set(state.products.map((p) => p.name))];
}

/** 모델에는 짧은 id(s1, s2…)를 보내고 결과를 슬롯 주소로 되돌립니다. */
function shortIds(segs: Segment[]) {
  const toShort = new Map(segs.map((s, i) => [s.slot_key, `s${i + 1}`]));
  const toSlot = new Map([...toShort].map(([k, v]) => [v, k]));
  return { short: (s: Segment) => ({ ...s, id: toShort.get(s.slot_key)! }), slot: (id: string) => toSlot.get(id) };
}

async function translateSegs(model: TextModel, segs: Segment[], opts: { sourceLocale: string; targetLocale: string; glossary: string[]; fixes?: Record<string, string> }) {
  const ids = shortIds(segs);
  const fixes = opts.fixes ? Object.fromEntries(Object.entries(opts.fixes).map(([k, v]) => [ids.short(segs.find((s) => s.slot_key === k)!).id, v])) : undefined;
  const prompt = buildTranslatePrompt(segs.map(ids.short), { ...opts, ...(fixes ? { fixes } : {}) });
  const out = await model.generateJson({ purpose: "translate", system: prompt.system, user: prompt.user, schemaName: "translation", schema: TRANSLATE_SCHEMA });
  const r = out.data as { segments?: { id?: string; text?: string }[] };
  const texts: Record<string, string> = {};
  for (const s of r.segments ?? []) {
    const slot = ids.slot(String(s.id));
    if (slot) texts[slot] = String(s.text ?? "");
  }
  return { texts, calls: out.calls };
}

async function verifySegs(model: TextModel, segs: Segment[], opts: { sourceLocale: string; targetLocale: string }) {
  const ids = shortIds(segs);
  const prompt = buildVerifyPrompt(segs.map(ids.short), opts);
  const out = await model.generateJson({ purpose: "translate.verify", system: prompt.system, user: prompt.user, schemaName: "translation_review", schema: VERIFY_SCHEMA });
  const r = out.data as { issues?: { segment_id?: string; type?: string; severity?: string; suggestion?: string }[] };
  const issues: Record<string, { type: string; severity: string; suggestion: string; message: string; source: string; translation: string }[]> = {};
  for (const i of r.issues ?? []) {
    const slot = ids.slot(String(i.segment_id));
    const seg = segs.find((s) => s.slot_key === slot);
    if (!slot || !seg) continue;
    (issues[slot] ??= []).push({
      type: String(i.type),
      severity: String(i.severity),
      suggestion: String(i.suggestion ?? "").slice(0, 400),
      message: `${ISSUE_TYPE_TEXT[String(i.type)] ?? i.type}: ${String(i.suggestion ?? "").slice(0, 200)}`,
      source: seg.source,
      translation: seg.text,
    });
  }
  return { issues, calls: out.calls };
}

// ───────── 번역 실행(작업) ─────────

export const RunSchema = z.object({ expected_revision: z.number().int().optional() });

/** 번역 → 결정적 검사 → AI 검증(R-15 1~3번)을 작업으로 시작합니다. */
export async function requestTranslation(db: Db, actor: Actor, projectId: string, locale: string, raw: unknown) {
  const input = RunSchema.parse(raw ?? {});
  const { result } = await withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    if (!project.targetLocales.includes(locale)) throw badRequest("대상 언어가 아닙니다. 설정에서 대상 언어를 먼저 추가하세요.");
    const asm = await currentAssembly(tx, project.id);
    if (!asm) throw badRequest("조립본이 없습니다.");
    const sources = await currentSources(tx, asm);
    return enqueueJob(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      kind: "translate",
      stage: null,
      inputFingerprint: canonicalHash({ asm: asm.id, sources }),
      payload: { locale, assembly_id: asm.id },
      message: `${locale} 번역을 기다리는 중입니다.`,
    });
  });
  return result;
}

export async function runTranslateJob(deps: JobDeps, job: JobRow): Promise<void> {
  const { db } = deps;
  const { locale, assembly_id } = job.payload as { locale: string; assembly_id: string };
  if (!deps.translator || !deps.verifier) throw new JobFailure("failed", MSG.providerNotConfigured, "not_configured");
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, job.projectId));
  const state = await loadProjectState(db, project!);
  const asm = await currentAssembly(db, project!.id);
  if (!asm || asm.id !== assembly_id) throw new JobFailure("failed", MSG.jobInputChanged, "input_changed");
  const segs = await sourceSegments(db, state, asm);
  if (canonicalHash({ asm: asm.id, sources: Object.fromEntries(segs.map((s) => [s.slot_key, s.source])) }) !== job.inputFingerprint) throw new JobFailure("failed", MSG.jobInputChanged, "input_changed");
  const opts = { sourceLocale: project!.baseLocale, targetLocale: locale, glossary: glossary(state) };
  const calls: AiCallRecord[] = [];
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ProviderError) {
        await recordAiCalls(db, job, [...calls, ...err.calls], { kind: "assembly", id: asm.id });
        throw new JobFailure(err.kind === "rate_limited" ? "rate_limited" : "failed", err.message, err.kind);
      }
      throw err;
    }
  };
  await setProgress(db, job, `${locale}로 번역하는 중입니다.`);
  const tr = await guard(() => translateSegs(deps.translator!, segs, opts));
  calls.push(...tr.calls);
  const translated = segs.map((s) => ({ ...s, text: tr.texts[s.slot_key] ?? "" }));
  await setProgress(db, job, `${locale} 번역을 검증하는 중입니다.`);
  const vr = await guard(() => verifySegs(deps.verifier!, translated, opts));
  calls.push(...vr.calls);
  await recordAiCalls(db, job, calls, { kind: "assembly", id: asm.id });

  await db.transaction(async (tx) => {
    await assertJobCurrent(tx, job);
    const fresh = await currentAssembly(tx, project!.id);
    if (fresh?.id !== asm.id) throw new JobFailure("failed", MSG.jobInputChanged, "input_changed");
    await tx
      .update(schema.translations)
      .set({ archivedAt: new Date() })
      .where(and(eq(schema.translations.projectId, project!.id), eq(schema.translations.locale, locale), isNull(schema.translations.archivedAt)));
    const [row] = await tx.insert(schema.translations).values({ projectId: project!.id, assemblyId: asm.id, locale, status: "issues" }).returning();
    let anyIssue = false;
    await tx.insert(schema.translationSegments).values(
      translated.map((s) => {
        const det = checkTranslation(s, opts);
        const ai = vr.issues[s.slot_key] ?? [];
        if (det.length || ai.length) anyIssue = true;
        return { projectId: project!.id, translationId: row!.id, slotKey: s.slot_key, sourceText: s.source, sourceHash: sha256Hex(s.source), text: s.text, status: det.length || ai.length ? "issue" : "ok", deterministicIssues: det, aiIssues: ai };
      }),
    );
    await tx.update(schema.translations).set({ status: anyIssue ? "issues" : "clean" }).where(eq(schema.translations.id, row!.id));
    await appendAudit(tx, { projectId: project!.id, ownerId: job.ownerId, actorUserId: null, event: "translation_run", payload: { locale, translation_id: row!.id, segments: translated.length, issues: anyIssue } });
    await completeJob(tx, job, `${locale} 번역과 검증을 마쳤습니다.`);
  });
}

// ───────── 구간 수정·AI 재수정·사람 확인 ─────────

async function loadCurrent(tx: Tx, project: ProjectRow, locale: string) {
  const asm = await currentAssembly(tx, project.id);
  const [tr] = asm
    ? await tx.select().from(schema.translations).where(and(eq(schema.translations.projectId, project.id), eq(schema.translations.locale, locale), eq(schema.translations.assemblyId, asm.id), isNull(schema.translations.archivedAt)))
    : [];
  if (!asm || !tr) throw notFound("번역이 없습니다. 먼저 번역을 실행하세요.");
  const segs = await tx.select().from(schema.translationSegments).where(eq(schema.translationSegments.translationId, tr.id));
  return { asm, tr, segs };
}

export const FixSchema = z.object({ segment_id: z.string(), text: z.string().max(4000), expected_revision: z.number().int().optional() });

/** 구간 직접 수정(R-15 4번): 결정적 검사를 다시 돌리고 그 언어의 확인을 취소합니다. */
export async function fixSegment(db: Db, actor: Actor, projectId: string, locale: string, raw: unknown) {
  const input = FixSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId, expectedRevision: input.expected_revision }, async ({ tx, project }) => {
    const { tr, segs } = await loadCurrent(tx, project, locale);
    const seg = segs.find((s) => s.id === input.segment_id);
    if (!seg) throw notFound("구간을 찾을 수 없습니다.");
    const state = await loadProjectState(tx, project);
    const slot = state.slots.find((s) => s.slot_key === seg.slotKey);
    const det = checkTranslation({ id: seg.id, slot_key: seg.slotKey, role: slot?.role ?? (seg.slotKey === "$subject" ? "subject" : "body"), source: seg.sourceText, text: input.text, ...(slot?.max_length ? { max_length: slot.max_length } : {}) }, { sourceLocale: project.baseLocale, targetLocale: locale, glossary: glossary(state) });
    await tx.update(schema.translationSegments).set({ text: input.text, deterministicIssues: det, aiIssues: [], status: det.length ? "issue" : "fixed", updatedAt: new Date() }).where(eq(schema.translationSegments.id, seg.id));
    await invalidate(tx, state, { kind: "translation_edited", locale }, actor);
    await appendAudit(tx, { projectId: project.id, ownerId: actor.ownerId, actorUserId: actor.actorUserId, event: "translation_segment_fixed", payload: { locale, translation_id: tr.id, slot_key: seg.slotKey, before: seg.text, after: input.text, by: "human" } });
    return { issues: det };
  });
}

export const RefixSchema = z.object({ segment_ids: z.array(z.string()).min(1).max(50) });

/** AI에게 다시 맡기기(R-15 4번): 지적 사항을 붙여 재번역 → 결정적 검사 → AI 재검증. 상한 3회 */
export async function aiRefix(db: Db, translator: TextModel | null, verifier: TextModel | null, actor: Actor, projectId: string, locale: string, raw: unknown) {
  const input = RefixSchema.parse(raw);
  if (!translator || !verifier) throw new AppError(503, MSG.providerNotConfigured, "not_configured");
  const project = await loadOwnedProject(db, actor.ownerId, projectId);
  const state = await loadProjectState(db, project);
  const pre = await db.transaction((tx) => loadCurrent(tx, project, locale));
  if (pre.tr.aiFixRounds >= MAX_AI_FIX_ROUNDS) throw badRequest(`AI 재수정은 ${MAX_AI_FIX_ROUNDS}회까지입니다. 남은 구간은 직접 고치세요.`);
  const targets = pre.segs.filter((s) => input.segment_ids.includes(s.id));
  if (!targets.length) throw notFound("구간을 찾을 수 없습니다.");
  const opts = { sourceLocale: project.baseLocale, targetLocale: locale, glossary: glossary(state) };
  const segs: Segment[] = targets.map((s) => {
    const slot = state.slots.find((x) => x.slot_key === s.slotKey);
    return { id: s.id, slot_key: s.slotKey, role: slot?.role ?? "body", source: s.sourceText, text: s.text ?? "", ...(slot?.max_length ? { max_length: slot.max_length } : {}) };
  });
  const fixes = Object.fromEntries(
    targets.map((s) => [s.slotKey, [...((s.deterministicIssues as { message: string }[]) ?? []), ...((s.aiIssues as { message: string }[]) ?? [])].map((i) => i.message).join(" / ") || "더 자연스럽고 정확하게"]),
  );
  const record = async (calls: AiCallRecord[]) => {
    if (calls.length)
      await db.insert(schema.aiCalls).values(calls.map((c) => ({ ownerId: actor.ownerId, projectId: project.id, purpose: c.purpose, targetKind: "translation", targetId: pre.tr.id, provider: c.provider, model: c.model, promptSha256: c.promptSha256, responseId: c.responseId ?? null, usage: c.usage ?? null, outcome: c.outcome, errorCode: c.errorCode ?? null, durationMs: c.durationMs ?? null })));
  };
  let tr;
  let vr;
  try {
    tr = await translateSegs(translator, segs, { ...opts, fixes });
    await record(tr.calls);
    vr = await verifySegs(verifier, segs.map((s) => ({ ...s, text: tr!.texts[s.slot_key] ?? s.text })), opts);
    await record(vr.calls);
  } catch (err) {
    if (err instanceof ProviderError) {
      await record(err.calls);
      throw new AppError(err.kind === "rate_limited" ? 429 : 502, err.message, err.kind);
    }
    throw err;
  }
  return withProjectMutation(db, { ...actor, projectId }, async ({ tx, project: locked }) => {
    const cur = await loadCurrent(tx, locked, locale);
    if (cur.tr.id !== pre.tr.id || cur.tr.aiFixRounds !== pre.tr.aiFixRounds) throw conflict("고치는 동안 번역이 바뀌었습니다. 다시 시도하세요.", "translation_changed");
    for (const s of segs) {
      const text = tr!.texts[s.slot_key] ?? s.text;
      const det = checkTranslation({ ...s, text }, opts);
      const ai = vr!.issues[s.slot_key] ?? [];
      await tx.update(schema.translationSegments).set({ text, deterministicIssues: det, aiIssues: ai, status: det.length || ai.length ? "issue" : "fixed", updatedAt: new Date() }).where(eq(schema.translationSegments.id, s.id));
    }
    await tx.update(schema.translations).set({ aiFixRounds: cur.tr.aiFixRounds + 1 }).where(eq(schema.translations.id, cur.tr.id));
    await invalidate(tx, await loadProjectState(tx, locked), { kind: "translation_edited", locale }, actor);
    await appendAudit(tx, { projectId: locked.id, ownerId: actor.ownerId, actorUserId: actor.actorUserId, event: "translation_segment_fixed", payload: { locale, translation_id: cur.tr.id, slot_keys: segs.map((s) => s.slot_key), by: "ai", round: cur.tr.aiFixRounds + 1 } });
    return { rounds: cur.tr.aiFixRounds + 1 };
  });
}

export const ConfirmTranslationSchema = z.object({ reviewer: z.string().trim().min(1, MSG.reviewerRequired).max(80, MSG.reviewerTooLong) });

/**
 * 언어별 사람 확인(R-15 5번): 원문이 바뀐 구간이 없어야 하고, 남은 문제는 "확인함"이 있어야 합니다.
 * 고지는 "AI 검증 통과"가 법적 승인을 뜻하지 않습니다.
 */
export async function confirmTranslation(db: Db, blobs: BlobStore, actor: Actor, projectId: string, locale: string, raw: unknown) {
  const input = ConfirmTranslationSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId }, async ({ tx, project }) => {
    const { asm, tr } = await loadCurrent(tx, project, locale);
    const [st] = await translationStates(tx, project.id, asm, [locale]);
    if (st!.stale) throw badRequest("조립 원문이 바뀐 구간이 있습니다. 다시 번역하세요.");
    const { warnings } = await approvalState(tx, blobs, project);
    const pending = warnings.filter((w) => w.kind === "translation" && w.target_ref.startsWith(`translation:${locale}:`) && !w.acknowledged);
    if (pending.length) throw badRequest(`해결되지 않은 번역 문제 ${pending.length}건을 고치거나 '확인함'을 눌러야 합니다.`);
    const segs = await tx.select().from(schema.translationSegments).where(eq(schema.translationSegments.translationId, tr.id));
    const hash = translationContentHash(segs);
    await tx
      .update(schema.translationConfirmations)
      .set({ revokedAt: new Date(), revokedReason: "다시 확인했습니다." })
      .where(and(eq(schema.translationConfirmations.translationId, tr.id), isNull(schema.translationConfirmations.revokedAt)));
    const [row] = await tx.insert(schema.translationConfirmations).values({ projectId: project.id, translationId: tr.id, locale, contentHash: hash, reviewerName: input.reviewer, actorUserId: actor.actorUserId }).returning({ id: schema.translationConfirmations.id });
    await appendAudit(tx, { projectId: project.id, ownerId: actor.ownerId, actorUserId: actor.actorUserId, event: "translation_confirmed", payload: { locale, translation_id: tr.id, confirmation_id: row!.id, content_hash: hash, reviewer: input.reviewer } });
    await refreshListStatus(tx, project);
    return { id: row!.id };
  });
}

/** 번역 화면 데이터 */
export async function translationView(db: Db, ownerId: string, projectId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const asm = await currentAssembly(db, project.id);
  const states = await translationStates(db, project.id, asm, project.targetLocales);
  const sources = asm ? await currentSources(db, asm) : {};
  const out = [];
  for (const st of states) {
    const segs = st.translationId ? await db.select().from(schema.translationSegments).where(eq(schema.translationSegments.translationId, st.translationId)) : [];
    const [tr] = st.translationId ? await db.select().from(schema.translations).where(eq(schema.translations.id, st.translationId)) : [];
    const [conf] = st.translationId
      ? await db.select().from(schema.translationConfirmations).where(and(eq(schema.translationConfirmations.translationId, st.translationId), isNull(schema.translationConfirmations.revokedAt)))
      : [];
    out.push({
      locale: st.locale,
      translation_id: st.translationId,
      confirmed: st.confirmed,
      stale: st.stale,
      ai_fix_rounds: tr?.aiFixRounds ?? 0,
      ai_fix_left: Math.max(0, MAX_AI_FIX_ROUNDS - (tr?.aiFixRounds ?? 0)),
      confirmation: conf ? { reviewer: conf.reviewerName, at: conf.at, valid: st.confirmed } : null,
      segments: segs.map((s) => ({
        id: s.id,
        slot_key: s.slotKey,
        source: s.sourceText,
        current_source: sources[s.slotKey] ?? null,
        text: s.text ?? "",
        status: sources[s.slotKey] !== undefined && sources[s.slotKey] !== s.sourceText ? "stale" : s.status,
        deterministic_issues: s.deterministicIssues,
        ai_issues: s.aiIssues,
        ack_ref: ACK_REF.translation(st.locale, s.id),
      })),
    });
  }
  return { base_locale: project.baseLocale, has_assembly: !!asm, locales: out };
}
