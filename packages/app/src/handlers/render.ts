import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import { MSG, failReason } from "@crm/domain";
import { assertJobCurrent, completeJob, setProgress, type JobRow } from "../queue.js";
import { expectedRenderFingerprint, loadProjectState } from "../snapshot.js";
import { refreshListStatus } from "../projects.js";
import { type JobDeps, loadJobProject, lockJobProject } from "./common.js";
import { JobFailure } from "./generate.js";
import { checkImage, renderImage } from "./image-work.js";

export const stepKey = (variantId: string, slotKey: string) => `render:${variantId}:${slotKey}`;
const regenKey = (variantId: string, slotKey: string) => `regen:${variantId}:${slotKey}`;

async function finish(deps: JobDeps, job: JobRow, generationId: string, message: string) {
  await deps.db.transaction(async (tx) => {
    await assertJobCurrent(tx, job);
    const locked = await lockJobProject(tx, job);
    await tx
      .update(schema.generations)
      .set({ status: "completed", completedAt: new Date() })
      .where(and(eq(schema.generations.id, generationId), isNull(schema.generations.archivedAt)));
    await completeJob(tx, job, message);
    await refreshListStatus(tx, locked);
  });
}

/**
 * 이미지 렌더(F-24) + AI 검사(F-26) + 자동 재생성 1회(F-27).
 * 후보 × 이미지 슬롯을 1장씩 처리하고 1장마다 체크포인트를 남깁니다. 재개하면 끝난 단계는 건너뜁니다(F-29).
 * mode=full: 이미 최신인 이미지는 다시 만들지 않고, 검사 fail이면 1번 자동 재생성합니다.
 * targets가 있으면 그 이미지만 새로 만듭니다.
 */
export async function runRenderJob(deps: JobDeps, job: JobRow): Promise<void> {
  const { db } = deps;
  const payload = job.payload as { generation_id: string; mode?: "full" | "targets" };
  const generationId = payload.generation_id;
  const targets = (job.targets as [string, string][] | null) ?? null;
  const full = !targets;

  const project = await loadJobProject(db, job);
  const state = await loadProjectState(db, project);
  const gen = state.generations.image;
  if (!gen || gen.id !== generationId || gen.dependsOn !== job.inputFingerprint) throw new JobFailure("failed", MSG.jobInputChanged, "input_changed");

  const imageSlots = state.slots.filter((s) => s.kind === "image");
  const work = gen.variants
    .flatMap((v) => imageSlots.map((s) => ({ variant: v, slot: s })))
    .filter((w) => !targets || targets.some(([vid, key]) => vid === w.variant.id && key === w.slot.slot_key));
  const steps = new Map(
    (await db.select({ k: schema.jobSteps.stepKey, r: schema.jobSteps.resultRef }).from(schema.jobSteps).where(eq(schema.jobSteps.jobId, job.id))).map((s) => [s.k, s.r]),
  );

  for (const [i, w] of work.entries()) {
    await setProgress(db, job, `이미지 ${i + 1}/${work.length}장을 만들고 검사하는 중입니다.`, { done: i, total: work.length });
    const current = state.images.find((img) => img.variantId === w.variant.id && img.slotKey === w.slot.slot_key);
    const fresh =
      !!current &&
      current.status === "done" &&
      current.renderFingerprint === expectedRenderFingerprint(state, w.variant.payload as Record<string, unknown>, w.slot.slot_key, current.regenerationReason);
    let imageId = steps.get(stepKey(w.variant.id, w.slot.slot_key)) ?? (full && fresh ? current!.id : null);
    if (!imageId) imageId = await renderImage(deps, job, state, w.variant, w.slot, { stepKey: stepKey(w.variant.id, w.slot.slot_key) });
    const result = await checkImage(deps, job, imageId);
    if (full && result.status === "fail") {
      const [img] = await db.select().from(schema.images).where(eq(schema.images.id, imageId));
      if ((img?.autoRegenerations ?? 0) === 0) {
        const reason = failReason(result.items, result.checks as never) || "AI 검사에서 확정 특징과 다른 부분이 발견되었습니다.";
        const regenId =
          steps.get(regenKey(w.variant.id, w.slot.slot_key)) ??
          (await renderImage(deps, job, await loadProjectState(db, project), w.variant, w.slot, { stepKey: regenKey(w.variant.id, w.slot.slot_key), reason, autoRegenerations: 1 }));
        // 두 번째도 fail이면 그대로 두고 사람이 판단합니다(최종 승인 전 확인 대상)
        await checkImage(deps, job, regenId);
      }
    }
  }
  await finish(deps, job, generationId, `이미지 ${work.length}장을 만들고 검사했습니다.`);
}

/** AI 재검사(F-28) */
export async function runCheckImageJob(deps: JobDeps, job: JobRow): Promise<void> {
  const { image_id, generation_id } = job.payload as { image_id: string; generation_id: string };
  await setProgress(deps.db, job, "이미지를 다시 검사하는 중입니다.");
  await checkImage(deps, job, image_id);
  await finish(deps, job, generation_id, "이미지를 다시 검사했습니다.");
}

/** 이 이미지만 재생성(F-28): 사유(와 장면 지정)를 붙여 새 버전을 만들고 검사합니다. */
export async function runRegenerateImageJob(deps: JobDeps, job: JobRow): Promise<void> {
  const { db } = deps;
  const { image_id, generation_id, reason, template, assembly_id, slot_key } = job.payload as {
    image_id: string;
    generation_id: string;
    reason: string;
    template?: string | null;
    assembly_id?: string;
    slot_key?: string;
  };
  const project = await loadJobProject(db, job);
  const state = await loadProjectState(db, project);
  const gen = state.generations.image;
  const [img] = await db.select().from(schema.images).where(eq(schema.images.id, image_id));
  const variant = gen?.variants.find((v) => v.id === img?.variantId);
  const slot = state.slots.find((s) => s.slot_key === img?.slotKey);
  if (!gen || gen.id !== generation_id || gen.dependsOn !== job.inputFingerprint || !variant || !slot) throw new JobFailure("failed", MSG.jobInputChanged, "input_changed");
  await setProgress(db, job, "이미지를 다시 만드는 중입니다.");
  const key = `manual:${image_id}`;
  const [done] = await db.select().from(schema.jobSteps).where(and(eq(schema.jobSteps.jobId, job.id), eq(schema.jobSteps.stepKey, key)));
  const newId =
    done?.resultRef ??
    (await renderImage(deps, job, state, variant, slot, {
      stepKey: key,
      reason,
      template: template ?? null,
      autoRegenerations: img?.autoRegenerations ?? 0,
      ...(assembly_id && slot_key ? { assembly: { id: assembly_id, slotKey: slot_key } } : {}),
    }));
  await checkImage(deps, job, newId);
  await finish(deps, job, generation_id, assembly_id ? "조립 이미지를 다시 만들고 검사했습니다." : "이미지를 다시 만들고 검사했습니다.");
}
