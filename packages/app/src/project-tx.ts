import { and, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db, type DbOrTx, type Tx } from "@crm/db";
import { MSG } from "@crm/domain";
import { AppError, conflict, notFound, toAppError } from "./errors.js";

export type ProjectRow = typeof schema.projects.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID_RE.test(v);

/** 소유자가 아니면(또는 없으면) 404. 존재 여부를 숨깁니다(F-04). */
export async function loadOwnedProject(db: DbOrTx, ownerId: string, projectId: string, opts: { forUpdate?: boolean } = {}): Promise<ProjectRow> {
  if (!isUuid(projectId)) throw notFound(MSG.projectNotFound);
  const q = db
    .select()
    .from(schema.projects)
    .where(and(eq(schema.projects.id, projectId), eq(schema.projects.ownerId, ownerId)));
  const rows = opts.forUpdate ? await q.for("update") : await q;
  const row = rows[0];
  if (!row) throw notFound(MSG.projectNotFound);
  return row;
}

export async function activeLockingJob(tx: DbOrTx, projectId: string) {
  const rows = await tx
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(
      and(eq(schema.jobs.projectId, projectId), inArray(schema.jobs.status, ["queued", "running"]), eq(schema.jobs.locksProject, true)),
    )
    .limit(1);
  return rows[0] ?? null;
}

export interface MutationContext {
  tx: Tx;
  project: ProjectRow;
  ownerId: string;
  actorUserId: string;
}

/**
 * 프로젝트 변경 1건 = 트랜잭션 1개(4.4).
 * 행 잠금으로 같은 프로젝트의 변경을 순서대로 처리하고, 실패하면 전부 롤백합니다.
 */
export async function withProjectMutation<T>(
  db: Db,
  args: { ownerId: string; actorUserId?: string; projectId: string; expectedRevision?: number | undefined; allowWhileJobRunning?: boolean },
  fn: (ctx: MutationContext) => Promise<T>,
): Promise<{ result: T; revision: number }> {
  try {
    return await mutate(db, args, fn);
  } catch (err) {
    throw toAppError(err) ?? err;
  }
}

async function mutate<T>(
  db: Db,
  args: { ownerId: string; actorUserId?: string; projectId: string; expectedRevision?: number | undefined; allowWhileJobRunning?: boolean },
  fn: (ctx: MutationContext) => Promise<T>,
): Promise<{ result: T; revision: number }> {
  return db.transaction(async (tx) => {
    const project = await loadOwnedProject(tx, args.ownerId, args.projectId, { forUpdate: true });
    if (!args.allowWhileJobRunning && (await activeLockingJob(tx, project.id))) {
      throw new AppError(409, MSG.jobRunning, "job_running");
    }
    if (args.expectedRevision !== undefined && args.expectedRevision !== project.revision) {
      throw conflict(MSG.revisionConflict, "revision_conflict");
    }
    const result = await fn({ tx, project, ownerId: args.ownerId, actorUserId: args.actorUserId ?? args.ownerId });
    const [updated] = await tx
      .update(schema.projects)
      .set({ revision: sql`${schema.projects.revision} + 1`, updatedAt: new Date() })
      .where(eq(schema.projects.id, project.id))
      .returning({ revision: schema.projects.revision });
    return { result, revision: updated!.revision };
  });
}
