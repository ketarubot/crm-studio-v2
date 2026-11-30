import { randomUUID } from "node:crypto";
import { and, eq, isNull, max } from "drizzle-orm";
import { schema } from "@crm/db";
import { MSG } from "@crm/domain";
import { JobSupersededError, assertJobCurrent, completeJob, setProgress, type JobRow } from "../queue.js";
import { expectedRenderFingerprint, loadProjectState } from "../snapshot.js";
import { refreshListStatus } from "../projects.js";
import { type JobDeps, loadJobProject, lockJobProject, recordAiCalls } from "./common.js";
import { JobFailure } from "./generate.js";

/**
 * 이미지 렌더(F-24의 단계 엔진 몫): 후보 × 이미지 슬롯을 1장씩 처리하고 1장마다 체크포인트를 남깁니다.
 * 재개하면 job_steps에 끝난 것으로 남은 이미지는 건너뜁니다. AI 검사(F-26)는 6단계에서 붙입니다.
 */
export async function runRenderJob(deps: JobDeps, job: JobRow): Promise<void> {
  const { db } = deps;
  const generationId = (job.payload as { generation_id: string }).generation_id;
  const targets = (job.targets as [string, string][] | null) ?? null;

  const project = await loadJobProject(db, job);
  const state = await loadProjectState(db, project);
  const gen = state.generations.image;
  if (!gen || gen.id !== generationId || gen.dependsOn !== job.inputFingerprint) throw new JobFailure("failed", MSG.jobInputChanged, "input_changed");

  const imageSlots = state.slots.filter((s) => s.kind === "image");
  const work = gen.variants
    .flatMap((v) => imageSlots.map((s) => ({ variant: v, slot: s })))
    .filter((w) => !targets || targets.some(([vid, key]) => vid === w.variant.id && key === w.slot.slot_key));
  const doneSteps = new Set(
    (await db.select({ k: schema.jobSteps.stepKey }).from(schema.jobSteps).where(eq(schema.jobSteps.jobId, job.id))).map((r) => r.k),
  );

  let done = work.filter((w) => doneSteps.has(stepKey(w.variant.id, w.slot.slot_key))).length;
  for (const w of work) {
    const key = stepKey(w.variant.id, w.slot.slot_key);
    if (doneSteps.has(key)) continue;
    await setProgress(db, job, `이미지 ${done + 1}/${work.length}장을 만드는 중입니다.`, { done, total: work.length });
    const spec = ((w.variant.payload as { slots?: Record<string, { prompt?: string }> }).slots ?? {})[w.slot.slot_key];
    const renderFp = expectedRenderFingerprint(state, w.variant.payload as Record<string, unknown>, w.slot.slot_key, null);

    let rendered;
    try {
      rendered = await deps.renderer.render({ slotKey: w.slot.slot_key, aspectRatio: w.slot.aspect_ratio ?? "4:3", prompt: spec?.prompt ?? "" });
    } catch (err) {
      const pe = err as { kind?: string; calls?: unknown[] };
      if (Array.isArray(pe.calls)) await recordAiCalls(db, job, pe.calls as never, { kind: "variant", id: w.variant.id });
      if (pe.kind === "rate_limited") throw new JobFailure("rate_limited", MSG.providerRateLimited, "rate_limited");
      if (pe.kind === "not_configured") throw new JobFailure("failed", MSG.providerNotConfigured, "not_configured");
      if (pe.kind === "failed") throw new JobFailure("failed", MSG.providerFailed, "provider_failed");
      throw err;
    }
    const stored = await deps.blobs.put(rendered.bytes);

    // 1장 = 짧은 트랜잭션 1개(이미지 행 + 체크포인트 + 호출 기록)
    await db.transaction(async (tx) => {
      await assertJobCurrent(tx, job);
      const locked = await lockJobProject(tx, job);
      const fresh = await loadProjectState(tx, locked);
      if (fresh.generations.image?.id !== generationId || fresh.generations.image.dependsOn !== job.inputFingerprint) throw new JobSupersededError();

      await tx
        .insert(schema.blobs)
        .values({ sha256: stored.sha256, size: stored.size, mime: rendered.mime, width: rendered.width, height: rendered.height, storageKey: stored.storageKey })
        .onConflictDoNothing();
      const [aiCallId] = await recordAiCalls(tx, job, [rendered.call], { kind: "variant", id: w.variant.id });
      const [ver] = await tx
        .select({ n: max(schema.images.version) })
        .from(schema.images)
        .where(and(eq(schema.images.variantId, w.variant.id), eq(schema.images.slotKey, w.slot.slot_key)));
      const [prev] = await tx
        .select({ id: schema.images.id })
        .from(schema.images)
        .where(and(eq(schema.images.variantId, w.variant.id), eq(schema.images.slotKey, w.slot.slot_key), isNull(schema.images.supersededAt)));
      // 이전 이미지는 닫으면서 새 이미지 id를 함께 기록합니다(닫힌 행은 다시 바꿀 수 없으므로 id를 먼저 만듦).
      const newId = randomUUID();
      if (prev) await tx.update(schema.images).set({ supersededAt: new Date(), supersededBy: newId }).where(eq(schema.images.id, prev.id));
      const [img] = await tx
        .insert(schema.images)
        .values({
          id: newId,
          projectId: job.projectId,
          variantId: w.variant.id,
          slotKey: w.slot.slot_key,
          version: (ver?.n ?? 0) + 1,
          status: "done",
          blobSha256: stored.sha256,
          renderFingerprint: renderFp,
          promptText: spec?.prompt ?? null,
          aiCallId: aiCallId ?? null,
          durationMs: rendered.call.durationMs ?? null,
        })
        .returning({ id: schema.images.id });
      await tx.insert(schema.jobSteps).values({ jobId: job.id, projectId: job.projectId, stepKey: key, status: "done", resultRef: img!.id });
    });
    done++;
  }

  await db.transaction(async (tx) => {
    await assertJobCurrent(tx, job);
    const locked = await lockJobProject(tx, job);
    await tx
      .update(schema.generations)
      .set({ status: "completed", completedAt: new Date() })
      .where(and(eq(schema.generations.id, generationId), isNull(schema.generations.archivedAt)));
    await completeJob(tx, job, `이미지 ${work.length}장을 만들었습니다.`);
    await refreshListStatus(tx, locked);
  });
}

export const stepKey = (variantId: string, slotKey: string) => `render:${variantId}:${slotKey}`;
