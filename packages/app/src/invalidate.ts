import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { schema, type Tx } from "@crm/db";
import { type Change, type Op, invalidationReason, planInvalidation } from "@crm/domain";
import { appendAudit } from "./audit.js";
import { loadInvalidationSnapshot, type ProjectState } from "./snapshot.js";

export interface ApplyContext {
  projectId: string;
  ownerId: string;
  actorUserId: string | null;
  reason: string;
}

/**
 * 무효화 계획(Op[])을 한 트랜잭션 안에서 적용합니다.
 * 모든 갱신은 "닫힘 1회" 규칙에 맞게 아직 열린 행만 대상으로 합니다.
 */
export async function applyOps(tx: Tx, ctx: ApplyContext, ops: Op[]): Promise<void> {
  const now = new Date();
  const { projectId: pid, reason } = ctx;
  for (const op of ops) {
    switch (op.op) {
      case "archiveGeneration":
        await tx
          .update(schema.generations)
          .set({ archivedAt: now, archivedReason: reason })
          .where(and(eq(schema.generations.id, op.generationId), eq(schema.generations.projectId, pid), isNull(schema.generations.archivedAt)));
        break;
      case "revokeSelection":
        await tx
          .update(schema.selections)
          .set({ revokedAt: now, revokedReason: reason })
          .where(and(eq(schema.selections.id, op.selectionId), eq(schema.selections.projectId, pid), isNull(schema.selections.revokedAt)));
        break;
      case "clearDraftFeatures":
        await tx
          .update(schema.products)
          .set({ draftFeatureSetId: null })
          .where(and(eq(schema.products.id, op.productId), eq(schema.products.projectId, pid)));
        break;
      case "markImagesStale":
        await tx
          .update(schema.images)
          .set({ status: "stale" })
          .where(and(inArray(schema.images.id, op.imageIds), eq(schema.images.projectId, pid), isNull(schema.images.supersededAt)));
        break;
      case "clearRegenerationContext":
        await tx
          .update(schema.generations)
          .set({ context: sql`${schema.generations.context} || '{"reusable": false}'::jsonb` })
          .where(and(eq(schema.generations.projectId, pid), eq(schema.generations.stage, op.stage), isNull(schema.generations.archivedAt)));
        break;
      case "cancelJobs":
        await tx
          .update(schema.jobs)
          .set({ status: "cancelled", finishedAt: now, message: reason })
          .where(and(inArray(schema.jobs.id, op.jobIds), eq(schema.jobs.projectId, pid), inArray(schema.jobs.status, ["waiting_retry", "failed"])));
        break;
      case "resetAssembly":
        await tx
          .update(schema.assemblies)
          .set({ resetAt: now, resetReason: reason })
          .where(and(eq(schema.assemblies.id, op.assemblyId), eq(schema.assemblies.projectId, pid), isNull(schema.assemblies.resetAt)));
        break;
      case "clearAssemblyImageSlots":
        await tx
          .update(schema.assemblySlots)
          .set({ imageId: null, updatedAt: now })
          .where(
            and(
              eq(schema.assemblySlots.assemblyId, op.assemblyId),
              eq(schema.assemblySlots.projectId, pid),
              inArray(schema.assemblySlots.slotKey, op.slotKeys),
            ),
          );
        break;
      case "archiveTranslations": {
        const rows = await tx
          .update(schema.translations)
          .set({ archivedAt: now })
          .where(and(eq(schema.translations.projectId, pid), inArray(schema.translations.locale, op.locales), isNull(schema.translations.archivedAt)))
          .returning({ id: schema.translations.id });
        if (rows.length) {
          await tx
            .update(schema.translationConfirmations)
            .set({ revokedAt: now, revokedReason: reason })
            .where(and(inArray(schema.translationConfirmations.translationId, rows.map((r) => r.id)), isNull(schema.translationConfirmations.revokedAt)));
        }
        break;
      }
      case "revokeTranslationConfirmations":
        await tx
          .update(schema.translationConfirmations)
          .set({ revokedAt: now, revokedReason: reason })
          .where(
            and(
              inArray(schema.translationConfirmations.id, op.confirmationIds),
              eq(schema.translationConfirmations.projectId, pid),
              isNull(schema.translationConfirmations.revokedAt),
            ),
          );
        break;
      case "supersedeReadability":
        await tx
          .update(schema.readabilityChecks)
          .set({ supersededAt: now })
          .where(and(inArray(schema.readabilityChecks.id, op.ids), eq(schema.readabilityChecks.projectId, pid), isNull(schema.readabilityChecks.supersededAt)));
        break;
      case "supersedeImageReviews":
        await tx
          .update(schema.imageReviews)
          .set({ supersededAt: now })
          .where(and(inArray(schema.imageReviews.id, op.ids), eq(schema.imageReviews.projectId, pid), isNull(schema.imageReviews.supersededAt)));
        break;
      case "revokeAcknowledgements":
        await tx
          .update(schema.acknowledgements)
          .set({ revokedAt: now, revokedReason: reason })
          .where(and(inArray(schema.acknowledgements.id, op.ids), eq(schema.acknowledgements.projectId, pid), isNull(schema.acknowledgements.revokedAt)));
        break;
      case "invalidateFinal": {
        const rows = await tx
          .update(schema.finalApprovals)
          .set({ invalidatedAt: now, invalidatedReason: op.reason })
          .where(and(eq(schema.finalApprovals.id, op.finalApprovalId), eq(schema.finalApprovals.projectId, pid), isNull(schema.finalApprovals.invalidatedAt)))
          .returning({ id: schema.finalApprovals.id });
        if (rows.length) {
          await appendAudit(tx, {
            projectId: pid,
            ownerId: ctx.ownerId,
            actorUserId: ctx.actorUserId,
            event: "final_invalidated",
            payload: { final_approval_id: op.finalApprovalId, reason: op.reason },
          });
        }
        break;
      }
    }
  }
}

/** 변경 → 계획 → 적용을 한 번에. 적용한 Op 목록을 돌려줍니다. */
export async function invalidate(tx: Tx, state: ProjectState, change: Change, actor: { ownerId: string; actorUserId: string | null }): Promise<Op[]> {
  const snapshot = await loadInvalidationSnapshot(tx, state);
  const ops = planInvalidation(change, snapshot);
  await applyOps(tx, { projectId: state.project.id, ownerId: actor.ownerId, actorUserId: actor.actorUserId, reason: invalidationReason(change) }, ops);
  return ops;
}
