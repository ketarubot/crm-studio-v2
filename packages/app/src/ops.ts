/**
 * 보조 기능(11단계): 오류 기록(F-39), 프롬프트 내보내기(F-38). 조회만 하고 AI를 부르지 않습니다.
 */
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { schema, type Db } from "@crm/db";
import { loadOwnedProject } from "./project-tx.js";
import { loadProjectState } from "./snapshot.js";

/** 저장된 job_failed 기록(최신순). 화면은 이번 세션의 요청 오류와 합쳐 보여 줍니다. */
export async function errorLog(db: Db, ownerId: string, projectId: string, limit = 50) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const rows = await db
    .select({ id: schema.auditEvents.id, at: schema.auditEvents.at, payload: schema.auditEvents.payload })
    .from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.projectId, project.id), eq(schema.auditEvents.event, "job_failed")))
    .orderBy(desc(schema.auditEvents.id))
    .limit(limit);
  return {
    errors: rows.map((r) => {
      const p = r.payload as { kind?: string; stage?: string | null; status?: string; message?: string; error_code?: string };
      return { id: String(r.id), at: r.at.toISOString(), kind: p.kind ?? null, stage: p.stage ?? null, status: p.status ?? null, message: p.message ?? "", code: p.error_code ?? null };
    }),
  };
}

/**
 * "프롬프트 내보내기 (JSON)"(F-38): 이미지 단계 후보별 title, strategy, palette, edited_pods,
 * 슬롯별 prompt, scene_spec, sent_prompt, model, prompt_sha256, reference_roles, ai_review.
 * 파일은 브라우저가 만듭니다.
 */
export async function promptExport(db: Db, ownerId: string, projectId: string) {
  const project = await loadOwnedProject(db, ownerId, projectId);
  const state = await loadProjectState(db, project);
  const gen = state.generations.image;
  const images = state.images;
  const callIds = images.map((i) => i.aiCallId).filter((x): x is string => !!x);
  const calls = callIds.length
    ? await db.select({ id: schema.aiCalls.id, model: schema.aiCalls.model, sha: schema.aiCalls.promptSha256 }).from(schema.aiCalls).where(inArray(schema.aiCalls.id, callIds))
    : [];
  const reviews = images.length
    ? await db
        .select()
        .from(schema.imageReviews)
        .where(and(inArray(schema.imageReviews.imageId, images.map((i) => i.id)), isNull(schema.imageReviews.supersededAt)))
    : [];
  const candidates = (gen?.variants ?? []).map((v) => {
    const payload = v.payload as { slots?: Record<string, { prompt?: string; scene_spec?: unknown }>; palette?: unknown };
    const slots = Object.entries(payload.slots ?? {}).map(([slotKey, s]) => {
      const img = images.find((i) => i.variantId === v.id && i.slotKey === slotKey);
      const call = calls.find((c) => c.id === img?.aiCallId);
      const review = reviews.find((r) => r.imageId === img?.id);
      return {
        slot_key: slotKey,
        prompt: s.prompt ?? "",
        scene_spec: s.scene_spec ?? null,
        sent_prompt: img?.promptText ?? null,
        model: call?.model ?? null,
        prompt_sha256: call?.sha ?? null,
        reference_roles: ((img?.referenceSet as [string, string, string][] | null) ?? []).map((r) => r[2]),
        ai_review: review ? { status: review.status, summary: review.summary, model: review.model, rules_version: review.rulesVersion } : null,
        image_version: img?.version ?? null,
      };
    });
    return {
      position: v.position + 1,
      title: v.title,
      strategy: v.strategy,
      palette: payload.palette ?? null,
      edited_pods: [...new Set((v.editedSlots ?? []).map((k) => k.split("/")[0]!))],
      slots,
    };
  });
  return {
    exported_at: new Date().toISOString(),
    project_id: project.id,
    generation: gen ? { id: gen.id, round: gen.round, status: gen.status } : null,
    candidates,
  };
}
