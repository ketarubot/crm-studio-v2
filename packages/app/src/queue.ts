import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { schema, type Db, type DbOrTx, type Tx } from "@crm/db";
import { MSG } from "@crm/domain";
import { appendAudit } from "./audit.js";

export type JobRow = typeof schema.jobs.$inferSelect;
export type JobKind = "generate" | "render" | "check_image" | "regenerate_image" | "crawl" | "translate" | "score" | "readability";

/** 이미지 작업은 재개(waiting_retry·failed 모두)가 가능합니다(F-10 3번, 8.1). */
export const RESUMABLE_WHEN_FAILED: JobKind[] = ["render", "check_image", "regenerate_image"];

export class JobSupersededError extends Error {
  constructor() {
    super(MSG.jobInputChanged);
  }
}

export async function enqueueJob(
  tx: Tx,
  job: {
    projectId: string;
    ownerId: string;
    kind: JobKind;
    stage?: string | null;
    inputFingerprint: string;
    payload?: Record<string, unknown>;
    targets?: unknown;
    message?: string;
    locksProject?: boolean;
  },
): Promise<JobRow> {
  const [row] = await tx
    .insert(schema.jobs)
    .values({
      projectId: job.projectId,
      ownerId: job.ownerId,
      kind: job.kind,
      stage: job.stage ?? null,
      inputFingerprint: job.inputFingerprint,
      payload: job.payload ?? {},
      targets: job.targets ?? null,
      message: job.message ?? "작업을 기다리는 중입니다.",
      locksProject: job.locksProject ?? true,
    })
    .returning();
  await tx.execute(sql`select pg_notify('crm_jobs', ${row!.id})`);
  return row!;
}

/** 대기 중인 작업 하나를 임대합니다. 여러 워커가 동시에 불러도 한 작업은 한 워커만 받습니다. */
export async function claimNextJob(db: Db, workerId: string, leaseMs: number): Promise<JobRow | null> {
  const result = await db.execute(sql`
    update jobs set
      status = 'running',
      lease_owner = ${workerId},
      lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000}),
      started_at = coalesce(started_at, now()),
      attempts = attempts + 1
    where id = (
      select id from jobs
      where status = 'queued' and run_after <= now()
      order by created_at
      for update skip locked
      limit 1
    )
    returning id`);
  const id = (result.rows[0] as { id?: string } | undefined)?.id;
  if (!id) return null;
  const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, id));
  return row ?? null;
}

export async function extendLease(db: Db, job: JobRow, leaseMs: number): Promise<void> {
  await db
    .update(schema.jobs)
    .set({ leaseExpiresAt: sql`now() + make_interval(secs => ${leaseMs / 1000})` })
    .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.token, job.token), eq(schema.jobs.status, "running")));
}

/**
 * 체크포인트마다 호출: 이 작업이 아직 실행 중이고 토큰이 같은지 잠금 상태로 확인합니다(4.6 3번).
 */
export async function assertJobCurrent(tx: Tx, job: JobRow): Promise<void> {
  const [row] = await tx
    .select({ status: schema.jobs.status, token: schema.jobs.token })
    .from(schema.jobs)
    .where(eq(schema.jobs.id, job.id))
    .for("update");
  if (!row || row.status !== "running" || row.token !== job.token) throw new JobSupersededError();
}

export async function setProgress(db: DbOrTx, job: JobRow, message: string, progress?: { done: number; total: number }): Promise<void> {
  // 진행 메시지는 같은 작업(같은 토큰)인 동안만 갱신합니다(4.6 2번).
  await db
    .update(schema.jobs)
    .set({ message, ...(progress ? { progress } : {}) })
    .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.token, job.token), eq(schema.jobs.status, "running")));
}

export async function completeJob(tx: Tx, job: JobRow, message = "완료되었습니다."): Promise<void> {
  await tx
    .update(schema.jobs)
    .set({ status: "completed", message, finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null })
    .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.token, job.token)));
}

/** 작업에 딸린 생성의 상태를 작업 상태에 맞춥니다. */
async function syncGenerationStatus(tx: Tx, job: JobRow, status: "waiting_retry" | "failed"): Promise<void> {
  const generationId = (job.payload as { generation_id?: string } | null)?.generation_id;
  if (!generationId) return;
  await tx
    .update(schema.generations)
    .set({ status })
    .where(and(eq(schema.generations.id, generationId), isNull(schema.generations.archivedAt), inArray(schema.generations.status, ["running"])));
}

/**
 * 실패 처리(4.6 4번): 429는 waiting_retry, 그 밖은 failed.
 * 사용자에게는 검증된 메시지만, history에는 job_failed(≤400자).
 */
export async function failJob(db: Db, job: JobRow, kind: "rate_limited" | "failed", userMessage: string, errorCode: string): Promise<void> {
  const message = userMessage.slice(0, 400);
  const status = kind === "rate_limited" ? "waiting_retry" : "failed";
  await db.transaction(async (tx) => {
    const rows = await tx
      .update(schema.jobs)
      .set({ status, message, errorMessage: message, errorCode, finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null })
      .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.token, job.token), eq(schema.jobs.status, "running")))
      .returning({ id: schema.jobs.id });
    if (!rows.length) return; // 이미 다른 상태로 바뀜(취소·재시작 복구)
    await syncGenerationStatus(tx, job, status);
    await appendAudit(tx, {
      projectId: job.projectId,
      ownerId: job.ownerId,
      actorUserId: null,
      event: "job_failed",
      payload: { job_id: job.id, kind: job.kind, stage: job.stage, status, message, error_code: errorCode },
    });
  });
}

/**
 * 재시작 복구(4.5): running으로 남은 작업 중 임대가 끝났거나 이 워커가 소유하던 것을 waiting_retry로 바꿉니다.
 * 워커 시작 시(onlyOwner=자기 id)와 프로젝트 조회 시(projectId) 호출합니다.
 */
export async function recoverInterruptedJobs(db: Db, opts: { workerId?: string; projectId?: string } = {}): Promise<number> {
  return db.transaction(async (tx) => {
    const conds = [eq(schema.jobs.status, "running")];
    if (opts.projectId) conds.push(eq(schema.jobs.projectId, opts.projectId));
    // 시각 비교는 모두 DB 시계로 합니다(앱 서버와 DB 시계가 어긋나도 판정이 같도록).
    const expired = lt(schema.jobs.leaseExpiresAt, sql`now()`);
    conds.push(opts.workerId ? or(expired, eq(schema.jobs.leaseOwner, opts.workerId))! : expired);
    const rows = await tx
      .update(schema.jobs)
      .set({ status: "waiting_retry", message: MSG.jobRestarted, leaseOwner: null, leaseExpiresAt: null })
      .where(and(...conds))
      .returning();
    for (const job of rows) await syncGenerationStatus(tx, job, "waiting_retry");
    return rows.length;
  });
}
