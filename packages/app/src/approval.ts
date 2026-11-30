import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { strToU8, zipSync } from "fflate";
import { z } from "zod";
import { schema, type Db, type DbOrTx } from "@crm/db";
import { ACK_REF, MSG, STAGE_LABEL, canonicalHash, sha256Hex, type Stage } from "@crm/domain";
import { renderEmail } from "@crm/email";
import { appendAudit } from "./audit.js";
import { assemblyView, buildEmailModel, currentAssembly, freeRenderStale, type AssemblyRow } from "./assembly.js";
import { AppError, badRequest, conflict } from "./errors.js";
import { loadOwnedProject, withProjectMutation, type ProjectRow } from "./project-tx.js";
import { buildProjectView, listHistory, refreshListStatus } from "./projects.js";
import { loadProjectState, type ProjectState } from "./snapshot.js";
import { translationStates, type TranslationState } from "./translation-status.js";
import { assemblyContentHash } from "./scoring.js";
import type { BlobStore } from "./ports.js";

interface Actor {
  ownerId: string;
  actorUserId: string;
}

export interface ApprovalWarning {
  kind: "product_check" | "readability" | "score" | "translation";
  target_ref: string;
  label: string;
  message: string;
  warning_hash: string;
  acknowledged: { id: string; reviewer: string; at: Date; note: string | null } | null;
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const exportSrc = {
  image: (_id: string, sha: string) => `images/${sha}`,
  blob: (sha: string) => `images/${sha}`,
};

/** 내보내기용 언어별 HTML(상대 경로 images/…). 같은 입력이면 같은 바이트 → 승인 해시 재비교(F-35) */
async function exportHtmls(db: DbOrTx, state: ProjectState, asm: AssemblyRow, translations: TranslationState[]) {
  const locales = [state.project.baseLocale, ...state.project.targetLocales];
  const htmls: Record<string, string> = {};
  const blobs = new Map<string, string>();
  for (const locale of locales) {
    const texts = locale === state.project.baseLocale ? undefined : (translations.find((t) => t.locale === locale)?.texts ?? undefined);
    const { model, blobs: used } = await buildEmailModel(db, state, asm, { locale, src: exportSrc, ...(texts ? { texts } : {}) });
    for (const b of used) blobs.set(b.sha, b.mime);
    // 확장자는 파일 형식으로 붙입니다
    let html = renderEmail(model, { target: "export" });
    for (const [sha, mime] of blobs) html = html.split(`images/${sha}"`).join(`images/${sha}.${EXT[mime] ?? "bin"}"`).split(`images/${sha}'`).join(`images/${sha}.${EXT[mime] ?? "bin"}'`);
    htmls[locale] = html;
  }
  return { htmls, blobs };
}

/** 승인 판정(서버가 계산, 11장 #1): 확인이 필요한 경고와 승인을 막는 항목 */
export async function approvalState(db: DbOrTx, blobs: BlobStore, project: ProjectRow) {
  const state = await loadProjectState(db, project);
  const asm = await currentAssembly(db, project.id);
  if (!asm) return { state, asm: null, warnings: [] as ApprovalWarning[], blockers: ["조립본이 없습니다. 이미지 단계에서 후보를 고르세요."], translations: [] as TranslationState[] };
  const slots = await db.select().from(schema.assemblySlots).where(eq(schema.assemblySlots.assemblyId, asm.id));
  const pods = await db.select().from(schema.assemblyPods).where(eq(schema.assemblyPods.assemblyId, asm.id));
  const acks = await db.select().from(schema.acknowledgements).where(and(eq(schema.acknowledgements.projectId, project.id), isNull(schema.acknowledgements.revokedAt)));
  const warnings: ApprovalWarning[] = [];
  const blockers: string[] = [];
  const podLabel = (id: string) => state.pods.find((p) => p.id === id)?.label ?? id;
  const slotLabel = (key: string) => {
    // 내부 키($subject, {pod}/$alt)는 화면에 그대로 보이지 않게 사람이 읽는 이름으로 바꿉니다.
    if (key === "$subject") return "메일 제목";
    if (key.endsWith("/$alt")) return `${podLabel(key.slice(0, -"/$alt".length))} 대체 텍스트`;
    const s = state.slots.find((x) => x.slot_key === key);
    return s ? `${podLabel(s.pod_id)}${s.item_index ? ` 카드 ${s.item_index + 1}` : ""}` : key;
  };
  const push = (w: Omit<ApprovalWarning, "acknowledged">) => {
    const ack = acks.find((a) => a.targetRef === w.target_ref && a.warningHash === w.warning_hash);
    warnings.push({ ...w, acknowledged: ack ? { id: ack.id, reviewer: ack.reviewerName, at: ack.at, note: ack.note } : null });
  };

  // 1) 제품 외형 자동 검사 fail·error(F-26)
  const imageIds = slots.map((s) => s.imageId).filter((x): x is string => !!x);
  const imgs = imageIds.length ? await db.select().from(schema.images).where(inArray(schema.images.id, imageIds)) : [];
  const reviews = imageIds.length
    ? await db.select().from(schema.imageReviews).where(and(inArray(schema.imageReviews.imageId, imageIds), isNull(schema.imageReviews.supersededAt)))
    : [];
  for (const s of slots.filter((x) => x.kind === "image")) {
    if (!s.imageId && !s.uploadBlobSha256) {
      blockers.push(`${slotLabel(s.slotKey)}: 이미지가 없는 슬롯이 있습니다.`);
      continue;
    }
    if (!s.imageId) continue; // 사람이 고른 업로드 사진은 AI 검사 대상이 아님
    const img = imgs.find((i) => i.id === s.imageId);
    const r = reviews.find((x) => x.imageId === s.imageId);
    if (!r || r.status === "fail" || r.status === "error") {
      push({
        kind: "product_check",
        target_ref: ACK_REF.image(s.imageId),
        label: `${slotLabel(s.slotKey)} 이미지`,
        message: !r ? "AI 검사 결과가 없습니다." : r.status === "fail" ? `AI 검사 불일치: ${r.summary ?? ""}` : `AI 검사를 하지 못했습니다: ${r.summary ?? ""}`,
        warning_hash: canonicalHash({ sha: img?.blobSha256, status: r?.status ?? "none", checks: r?.checks ?? null }),
      });
    }
  }

  // 2) 겹침·가독성(R-13), 언어별
  const checks = await db.select().from(schema.readabilityChecks).where(and(eq(schema.readabilityChecks.assemblyId, asm.id), isNull(schema.readabilityChecks.supersededAt)));
  const groups = new Map<string, typeof checks>();
  for (const c of checks) groups.set(`${c.podId}|${c.locale}`, [...(groups.get(`${c.podId}|${c.locale}`) ?? []), c]);
  for (const [key, list] of groups) {
    const ws = list.flatMap((c) => (c.warnings as { message: string }[]) ?? []);
    if (!ws.length) continue;
    const [podId, locale] = key.split("|") as [string, string];
    push({
      kind: "readability",
      target_ref: ACK_REF.readability(podId, locale),
      label: `${podLabel(podId)} (${locale})`,
      message: ws.map((w) => w.message).join(" / "),
      warning_hash: canonicalHash(list.map((c) => ({ kind: c.kind, w: c.warnings })).sort((a, b) => (a.kind < b.kind ? -1 : 1))),
    });
  }

  // 3) 점수선 미달(R-07)
  const scoring = project.scoring as { enabled?: boolean; scope?: string[]; threshold?: number | null };
  const translations = await translationStates(db, project.id, asm, project.targetLocales);
  if (scoring.enabled && scoring.threshold != null && (scoring.scope ?? []).includes("assembly")) {
    const contentHash = await assemblyContentHash(db, state, asm, project.baseLocale);
    const [score] = await db
      .select()
      .from(schema.scores)
      .where(and(eq(schema.scores.projectId, project.id), eq(schema.scores.targetKind, "assembly"), eq(schema.scores.contentHash, contentHash)))
      .orderBy(desc(schema.scores.at))
      .limit(1);
    if (score && Number(score.total) < scoring.threshold) {
      push({ kind: "score", target_ref: ACK_REF.score(`assembly:${project.baseLocale}`), label: "조립본 점수", message: `점수 ${Number(score.total)}점이 점수선 ${scoring.threshold}점보다 낮습니다.`, warning_hash: canonicalHash({ id: score.id, total: score.total, threshold: scoring.threshold }) });
    }
  }

  // 4) 번역 검증에서 해결되지 않은 문제(R-15)와 미확인 언어
  for (const t of translations) {
    for (const u of t.unresolved) push({ kind: "translation", target_ref: ACK_REF.translation(t.locale, u.segmentId), label: `${t.locale} ${slotLabel(u.slotKey)}`, message: (u.issues as { message?: string; suggestion?: string }[]).map((i) => i.message ?? i.suggestion ?? "").filter(Boolean).join(" / ") || "해결되지 않은 번역 문제", warning_hash: canonicalHash(u.issues) });
    if (!t.translationId) blockers.push(`${t.locale}: 번역이 없습니다.`);
    else if (!t.confirmed) blockers.push(`${t.locale}: 사람 확인이 필요합니다.`);
  }

  // 막는 항목: 카피 정책 위반(R-10), 이미지 파일 해시 불일치, 자유 배치 alt·렌더링
  for (const s of slots.filter((x) => x.kind === "copy" && ((x.policyIssues as string[] | null)?.length ?? 0) > 0)) {
    blockers.push(`${slotLabel(s.slotKey)}: 카피 정책 위반 - ${(s.policyIssues as string[])[0]}`);
  }
  for (const img of imgs) {
    if (!img.blobSha256) continue;
    const [b] = await db.select().from(schema.blobs).where(eq(schema.blobs.sha256, img.blobSha256));
    const ok = b ? await blobs.get(b.storageKey).then((d) => sha256Hex(d) === img.blobSha256, () => false) : false;
    if (!ok) blockers.push(`이미지 파일 해시가 기록과 다릅니다(${img.blobSha256.slice(0, 12)}).`);
  }
  const view = await assemblyView(db as Db, project.ownerId, project.id);
  for (const p of pods.filter((x) => x.mode === "free")) {
    if (!(p.altText ?? "").trim()) blockers.push(`${podLabel(p.podId)}: 자유 배치 POD의 대체 텍스트가 없습니다.`);
  }
  for (const id of view?.free_render_stale ?? []) blockers.push(`${podLabel(id)}: 자유 배치 POD를 다시 렌더링해야 합니다.`);
  for (const t of translations.filter((x) => x.texts)) {
    for (const id of await freeRenderStale(db, state, asm, t.locale, t.texts!)) blockers.push(`${podLabel(id)} (${t.locale}): 자유 배치 POD를 언어별로 렌더링해야 합니다.`);
    for (const p of pods.filter((x) => x.mode === "free")) if (!(t.texts![`${p.podId}/$alt`] ?? "").trim()) blockers.push(`${podLabel(p.podId)} (${t.locale}): 대체 텍스트 번역이 없습니다.`);
  }
  for (const w of warnings.filter((x) => !x.acknowledged)) blockers.push(`${w.label}: 경고를 확인해야 합니다.`);
  return { state, asm, warnings, blockers, translations };
}

/** 승인 화면 데이터: 경고, 막는 항목, 선택 이력, 현재·직전 최종 승인 */
export async function approvalView(db: Db, blobs: BlobStore, ownerId: string, projectId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const { state, warnings, blockers } = await approvalState(db, blobs, project);
  const finals = await db.select().from(schema.finalApprovals).where(eq(schema.finalApprovals.projectId, project.id)).orderBy(desc(schema.finalApprovals.at)).limit(5);
  const current = finals.find((f) => !f.invalidatedAt) ?? null;
  const lastInvalidated = finals.find((f) => f.invalidatedAt) ?? null;
  const selections = (["order", "copy", "image"] as Stage[]).map((stage) => {
    const sel = state.selections[stage];
    const v = sel ? state.generations[stage]?.variants.find((x) => x.id === sel.variantId) : undefined;
    return { stage, label: STAGE_LABEL[stage], title: v?.title ?? null, reviewer: sel?.reviewerName ?? null, note: sel?.note ?? null, auto: sel?.auto ?? false, at: sel?.at ?? null };
  });
  return {
    warnings,
    blockers,
    can_finalize: blockers.length === 0,
    selections,
    final: current ? { id: current.id, reviewer: current.reviewerName, at: current.at, checks: current.checks, content_hashes: current.contentHashes } : null,
    last_invalidated: !current && lastInvalidated ? { at: lastInvalidated.invalidatedAt, reason: lastInvalidated.invalidatedReason } : null,
  };
}

export const AckSchema = z.object({
  target_kind: z.enum(["product_check", "readability", "score", "translation"]),
  target_ref: z.string().max(200),
  warning_hash: z.string().regex(/^[0-9a-f]{64}$/),
  reviewer: z.string().trim().min(1, MSG.reviewerRequired).max(80, MSG.reviewerTooLong),
  note: z.string().trim().max(1000).optional(),
});

/** 경고 "확인함"(R-14): 지금 계산한 경고 해시와 같아야 합니다. 경고가 바뀌면 확인은 자동으로 무효 */
export async function acknowledgeWarning(db: Db, blobs: BlobStore, actor: Actor, projectId: string, raw: unknown) {
  const input = AckSchema.parse(raw);
  return withProjectMutation(db, { ...actor, projectId }, async ({ tx, project }) => {
    const { warnings } = await approvalState(tx, blobs, project);
    const w = warnings.find((x) => x.target_ref === input.target_ref && x.kind === input.target_kind);
    if (!w) throw badRequest("확인할 경고를 찾을 수 없습니다.");
    if (w.warning_hash !== input.warning_hash) throw conflict("경고 내용이 바뀌었습니다. 새로 고친 뒤 다시 확인하세요.", "warning_changed");
    if (w.acknowledged) return { id: w.acknowledged.id };
    const [row] = await tx
      .insert(schema.acknowledgements)
      .values({ projectId: project.id, targetKind: input.target_kind, targetRef: input.target_ref, warningHash: input.warning_hash, reviewerName: input.reviewer, actorUserId: actor.actorUserId, note: input.note || null })
      .returning({ id: schema.acknowledgements.id });
    await appendAudit(tx, { projectId: project.id, ownerId: actor.ownerId, actorUserId: actor.actorUserId, event: "acknowledged", payload: { acknowledgement_id: row!.id, target_kind: input.target_kind, target_ref: input.target_ref, warning_hash: input.warning_hash, reviewer: input.reviewer, note: input.note ?? null } });
    return { id: row!.id };
  });
}

export const FinalizeSchema = z.object({
  reviewer: z.string().trim().min(1, MSG.reviewerRequired).max(80, MSG.reviewerTooLong),
  checks: z.object({ facts: z.boolean(), copy: z.boolean(), images: z.boolean(), legal: z.boolean() }),
});

/** 최종 승인 1회(R-14 + F-34): 막는 항목이 없어야 하고 체크리스트 4개가 모두 필요. 언어별 HTML 해시를 저장합니다. */
export async function finalizeProject(db: Db, blobs: BlobStore, actor: Actor, projectId: string, raw: unknown) {
  const input = FinalizeSchema.parse(raw);
  if (!Object.values(input.checks).every(Boolean)) throw badRequest("체크리스트 4개(제품 사실, 카피와 여백 600/375, 이미지, 필수 고지)를 모두 확인하세요.");
  return withProjectMutation(db, { ...actor, projectId }, async ({ tx, project }) => {
    const { state, asm, warnings, blockers, translations } = await approvalState(tx, blobs, project);
    if (blockers.length || !asm) throw badRequest(`최종 승인 전에 남은 항목이 있습니다: ${blockers.slice(0, 3).join(" / ")}`);
    const [existing] = await tx.select().from(schema.finalApprovals).where(and(eq(schema.finalApprovals.projectId, project.id), isNull(schema.finalApprovals.invalidatedAt)));
    if (existing) return { id: existing.id };
    const { htmls, blobs: used } = await exportHtmls(tx, state, asm, translations);
    const contentHashes = Object.fromEntries(Object.entries(htmls).map(([l, h]) => [l, sha256Hex(h)]));
    const imageHashes = Object.fromEntries([...used.keys()].map((sha) => [sha, sha]));
    const [row] = await tx
      .insert(schema.finalApprovals)
      .values({
        projectId: project.id,
        reviewerName: input.reviewer,
        actorUserId: actor.actorUserId,
        checks: input.checks,
        acknowledgementIds: warnings.map((w) => w.acknowledged!.id),
        selectionIds: (["order", "copy", "image"] as Stage[]).map((s) => state.selections[s]!.id),
        imageHashes,
        contentHashes,
      })
      .returning({ id: schema.finalApprovals.id });
    await appendAudit(tx, { projectId: project.id, ownerId: actor.ownerId, actorUserId: actor.actorUserId, event: "finalize", payload: { final_approval_id: row!.id, reviewer: input.reviewer, content_hashes: contentHashes, acknowledgements: warnings.length } });
    await refreshListStatus(tx, project);
    return { id: row!.id };
  });
}

const README = `CRM Variation Studio 내보내기
================================

이 ZIP은 과제용 프로토타입이 만든 이메일 초안입니다. 발송 기능은 없습니다.

발송 전에 할 일
1. images/ 폴더의 이미지를 이미지 서버에 올리고, HTML 안의 images/… 경로를 호스팅 URL로 바꾸세요.
2. 수신 동의를 받은 대상에게만 보내세요.
3. 메일 하단에 수신 거부 방법과 발신자 정보를 넣으세요.
4. 언어별 파일: email.html(베이스 언어), email.<언어>.html(번역).
5. manifest.json에 선택·승인·AI 호출 기록이 들어 있습니다.
`;

/** manifest.json: 최종 승인 없이도 받을 수 있습니다(F-35) */
export async function buildManifest(db: Db, blobs: BlobStore, ownerId: string, projectId: string) {
  const project = await buildProjectView(db, ownerId, projectId);
  return {
    schema_version: 2,
    project,
    assembly: await assemblyView(db, ownerId, projectId),
    approval: await approvalView(db, blobs, ownerId, projectId),
    history: await listHistory(db, ownerId, projectId),
  };
}

/** ZIP 내보내기(F-35): 최종 승인 필요. 파일 무결성과 언어별 HTML 해시를 승인 때와 다시 비교합니다. */
export async function exportZip(db: Db, blobs: BlobStore, ownerId: string, projectId: string): Promise<{ zip: Uint8Array; filename: string }> {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const [final] = await db.select().from(schema.finalApprovals).where(and(eq(schema.finalApprovals.projectId, project.id), isNull(schema.finalApprovals.invalidatedAt)));
  if (!final) throw new AppError(400, "최종 승인 후에 내보낼 수 있습니다.", "not_finalized");
  const state = await loadProjectState(db, project);
  const asm = await currentAssembly(db, project.id);
  if (!asm) throw badRequest("조립본이 없습니다.");
  const translations = await translationStates(db, project.id, asm, project.targetLocales);
  const { htmls, blobs: used } = await exportHtmls(db, state, asm, translations);
  const approved = final.contentHashes as Record<string, string>;
  for (const [locale, html] of Object.entries(htmls)) if (approved[locale] !== sha256Hex(html)) throw conflict("승인 이후 내용이 변경되었습니다.", "changed_after_approval");
  if (Object.keys(approved).length !== Object.keys(htmls).length) throw conflict("승인 이후 내용이 변경되었습니다.", "changed_after_approval");
  const files: Record<string, Uint8Array> = {};
  for (const [sha, mime] of used) {
    const [b] = await db.select().from(schema.blobs).where(eq(schema.blobs.sha256, sha));
    const data = b ? await blobs.get(b.storageKey) : null;
    if (!data || sha256Hex(data) !== sha) throw conflict("승인 이후 내용이 변경되었습니다.", "changed_after_approval");
    files[`images/${sha}.${EXT[mime] ?? "bin"}`] = data;
  }
  for (const [locale, html] of Object.entries(htmls)) files[locale === project.baseLocale ? "email.html" : `email.${locale}.html`] = strToU8(html);
  files["manifest.json"] = strToU8(JSON.stringify(await buildManifest(db, blobs, ownerId, projectId), null, 2));
  files["README.txt"] = strToU8(README);
  const zip = zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, [v, { mtime: new Date("2026-01-01T00:00:00Z") }]])), { level: 6 });
  return { zip, filename: `crm-email-${project.id.slice(0, 8)}.zip` };
}

