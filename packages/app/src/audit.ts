import { schema, type DbOrTx } from "@crm/db";

/** 7장 이벤트 이름. 추가만 합니다. */
export type AuditEvent =
  | "project_created"
  | "brief_updated"
  | "settings_updated"
  | "source_collected"
  | "pods_updated"
  | "product_references_updated"
  | "product_features_confirmed"
  | "product_features_changed"
  | "pod_style_references_updated"
  | "feedback"
  | "select"
  | "candidate_edited"
  | "image_prompt_edited"
  | "image_prompts_approved"
  | "check-image"
  | "regenerate-image"
  | "score_recorded"
  | "assembly_edited"
  | "assembly_layout_changed"
  | "translation_run"
  | "translation_segment_fixed"
  | "translation_confirmed"
  | "acknowledged"
  | "final_invalidated"
  | "finalize"
  | "job_failed";

export async function appendAudit(
  tx: DbOrTx,
  e: { projectId: string | null; ownerId: string; actorUserId: string | null; event: AuditEvent; payload?: Record<string, unknown> },
): Promise<void> {
  await tx.insert(schema.auditEvents).values({
    projectId: e.projectId,
    ownerId: e.ownerId,
    actorUserId: e.actorUserId,
    event: e.event,
    payload: e.payload ?? {},
  });
}
