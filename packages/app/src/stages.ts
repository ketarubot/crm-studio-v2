import { and, desc, eq, isNull, max, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db, type Tx } from "@crm/db";
import { GENERATION_STAGES, MSG, STAGE_LABEL, assertCanGenerate, assertCanSelect, type Stage } from "@crm/domain";
import { appendAudit } from "./audit.js";
import { createAssemblyFromSelections } from "./assembly.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { invalidate } from "./invalidate.js";
import { isUuid, withProjectMutation } from "./project-tx.js";
import { refreshListStatus } from "./projects.js";
import { enqueueJob, RESUMABLE_WHEN_FAILED, type JobKind, type JobRow } from "./queue.js";
import { imageGateProblems, loadProjectState, toEngineSnapshot, type ProjectState } from "./snapshot.js";

const stageEnum = z.enum(GENERATION_STAGES);

export const GenerateSchema = z.object({
  stage: stageEnum,
  feedback: z.string().trim().max(2000).optional(),
  resume: z.boolean().optional(),
  expected_revision: z.number().int().optional(),
});

export const SelectSchema = z.object({
  stage: stageEnum,
  variant_id: z.string(),
  reviewer: z.string(),
  note: z.string(),
  expected_revision: z.number().int().optional(),
});

interface Actor {
  ownerId: string;
  actorUserId: string;
}

/** 후보별 최신 피드백 id(재생성 맥락) */
async function latestFeedbackIds(tx: Tx, generationId: string): Promise<string[]> {
  const rows = await tx
    .selectDistinctOn([schema.feedback.variantId], { id: schema.feedback.id })
    .from(schema.feedback)
    .where(eq(schema.feedback.generationId, generationId))
    .orderBy(schema.feedback.variantId, desc(schema.feedback.at));
  return rows.map((r) => r.id);
}

/**
 * 생성 요청(F-10): 앞 단계 선택 확인 → (재개가 아니면) 보관·무효화 → 생성·작업 등록 → 202.
 * 실제 후보 생성은 워커가 잠금 밖에서 합니다.
 */
export async function requestGenerate(db: Db, actor: Actor, projectId: string, raw: unknown): Promise<{ job: JobRow }> {
  const input = GenerateSchema.parse(raw);
  if (input.resume) {
    const job = await findResumableJob(db, actor, projectId, input.stage);
    return { job: await resumeJob(db, actor, projectId, job.id) };
  }
  const { result } = await withProjectMutation(
    db,
    { ...actor, projectId, expectedRevision: input.expected_revision },
    async ({ tx, project }) => {
      const state = await loadProjectState(tx, project);
      const fingerprint = assertCanGenerate(input.stage, toEngineSnapshot(state));
      // 재개가 아닌 image 생성은 제품 특징 게이트를 먼저 확인합니다(F-10 2·4번, R-04 5번)
      if (input.stage === "image") {
        const gate = imageGateProblems(state);
        if (gate.length) throw badRequest(gate.join(" "));
      }
      const previous = state.generations[input.stage];

      // 직전 시도가 실패했고 입력이 같으면 이전 맥락을 그대로 씁니다(F-10 5번).
      const prevCtx = (previous?.context ?? {}) as Record<string, unknown>;
      const reuse = previous && previous.status === "failed" && previous.dependsOn === fingerprint && prevCtx.reusable !== false;
      const context = reuse
        ? prevCtx
        : {
            reusable: true,
            feedback_ids: previous ? await latestFeedbackIds(tx, previous.id) : [],
            generation_feedback: input.feedback ?? null,
          };

      await invalidate(tx, state, { kind: "stage_regenerated", stage: input.stage }, actor);
      if (input.feedback !== undefined) {
        await tx.update(schema.projects).set({ generationFeedback: input.feedback }).where(eq(schema.projects.id, project.id));
      }

      const [roundRow] = await tx
        .select({ n: max(schema.generations.round) })
        .from(schema.generations)
        .where(and(eq(schema.generations.projectId, project.id), eq(schema.generations.stage, input.stage)));
      const [generation] = await tx
        .insert(schema.generations)
        .values({
          projectId: project.id,
          stage: input.stage,
          round: (roundRow?.n ?? 0) + 1,
          status: "running",
          dependsOn: fingerprint,
          podVersion: state.podVersion,
          parentGenerationId: previous?.id ?? null,
          context,
        })
        .returning();
      const job = await enqueueJob(tx, {
        projectId: project.id,
        ownerId: actor.ownerId,
        kind: "generate",
        stage: input.stage,
        inputFingerprint: fingerprint,
        payload: { generation_id: generation!.id },
        message: `${STAGE_LABEL[input.stage]} 후보 생성을 기다리는 중입니다.`,
      });
      await refreshListStatus(tx, project);
      return job;
    },
  );
  return { job: result };
}

/** 후보 선택(F-18). 다음 단계는 자동으로 시작하지 않습니다. */
export async function selectCandidate(db: Db, actor: Actor, projectId: string, raw: unknown) {
  const input = SelectSchema.parse(raw);
  if (!isUuid(input.variant_id)) throw notFound(MSG.variantNotFound);
  const { result } = await withProjectMutation(
    db,
    { ...actor, projectId, expectedRevision: input.expected_revision },
    async ({ tx, project }) => {
      const state = await loadProjectState(tx, project);
      const checked = assertCanSelect(
        { stage: input.stage, variantId: input.variant_id, reviewerName: input.reviewer, note: input.note },
        toEngineSnapshot(state),
      );
      const ops = await invalidate(tx, state, { kind: "stage_selected", stage: input.stage }, actor);
      const [sel] = await tx
        .insert(schema.selections)
        .values({
          projectId: project.id,
          stage: input.stage,
          generationId: checked.generationId,
          variantId: input.variant_id,
          dependsOn: checked.dependsOn,
          variantPayloadHash: checked.variantPayloadHash,
          reviewerName: input.reviewer.trim(),
          note: input.note.trim(),
          actorUserId: actor.actorUserId,
        })
        .returning();
      await appendAudit(tx, {
        projectId: project.id,
        ownerId: actor.ownerId,
        actorUserId: actor.actorUserId,
        event: "select",
        payload: {
          stage: input.stage,
          selection_id: sel!.id,
          generation_id: checked.generationId,
          variant_id: input.variant_id,
          reviewer: input.reviewer.trim(),
          note: input.note.trim(),
          invalidated: ops.map((o) => o.op),
        },
      });
      // 이미지까지 고르면 선택된 순서·카피·이미지로 조립본을 만듭니다(R-10)
      if (input.stage === "image") await createAssemblyFromSelections(tx, project);
      await refreshListStatus(tx, project);
      return sel!;
    },
  );
  return result;
}

async function findResumableJob(db: Db, actor: Actor, projectId: string, stage: Stage): Promise<JobRow> {
  const rows = await db
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.projectId, projectId), eq(schema.jobs.ownerId, actor.ownerId), eq(schema.jobs.stage, stage)))
    .orderBy(desc(schema.jobs.createdAt))
    .limit(1);
  if (!rows[0]) throw badRequest(MSG.jobNotResumable);
  return rows[0];
}

/**
 * 저장된 작업 재개(F-29): waiting_retry(모든 작업) 또는 failed(이미지 작업)만.
 * 새 작업 토큰을 발급하므로 이전 실행이 아직 살아 있어도 체크포인트에서 멈춥니다.
 */
export async function resumeJob(db: Db, actor: Actor, projectId: string, jobId: string): Promise<JobRow> {
  if (!isUuid(jobId)) throw notFound();
  const { result } = await withProjectMutation(db, { ...actor, projectId }, async ({ tx, project }) => {
    const [job] = await tx
      .select()
      .from(schema.jobs)
      .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.projectId, project.id)))
      .for("update");
    if (!job) throw notFound();
    const resumable = job.status === "waiting_retry" || (job.status === "failed" && RESUMABLE_WHEN_FAILED.includes(job.kind as JobKind));
    if (!resumable) throw badRequest(MSG.jobNotResumable);

    const generationId = (job.payload as { generation_id?: string }).generation_id;
    if (generationId) {
      const state = await loadProjectState(tx, project);
      const gen = Object.values(state.generations).find((g) => g?.id === generationId);
      const stillValid = gen && gen.dependsOn === job.inputFingerprint;
      if (!stillValid) throw new AppError(409, MSG.jobInputChanged, "job_input_changed");
      await tx
        .update(schema.generations)
        .set({ status: "running" })
        .where(and(eq(schema.generations.id, generationId), isNull(schema.generations.archivedAt)));
    }
    const [updated] = await tx
      .update(schema.jobs)
      .set({
        status: "queued",
        token: sql`uuidv7()`,
        message: "저장된 작업을 다시 기다리는 중입니다.",
        errorMessage: null,
        errorCode: null,
        finishedAt: null,
        runAfter: sql`now()`,
      })
      .where(eq(schema.jobs.id, job.id))
      .returning();
    await tx.execute(sql`select pg_notify('crm_jobs', ${job.id})`);
    await refreshListStatus(tx, project);
    return updated!;
  });
  return result;
}

/**
 * 이미지 렌더 작업 등록. F-23(프롬프트 검수·승인)은 6단계에서 이 함수를 감싸 구현합니다.
 * 지금은 단계 엔진의 1장 단위 체크포인트를 검증하기 위한 내부 진입점입니다.
 */
export async function enqueueRender(db: Db, actor: Actor, projectId: string, opts: { targets?: [string, string][] } = {}): Promise<JobRow> {
  const { result } = await withProjectMutation(db, { ...actor, projectId }, async ({ tx, project }) => {
    const state: ProjectState = await loadProjectState(tx, project);
    const gen = state.generations.image;
    if (!gen || !["designed", "completed"].includes(gen.status)) throw badRequest(MSG.stageNotGeneratable);
    await tx.update(schema.generations).set({ status: "running" }).where(eq(schema.generations.id, gen.id));
    return enqueueJob(tx, {
      projectId: project.id,
      ownerId: actor.ownerId,
      kind: "render",
      stage: "image",
      inputFingerprint: gen.dependsOn,
      payload: { generation_id: gen.id, mode: opts.targets ? "targets" : "full" },
      targets: opts.targets ?? null,
      message: "이미지 생성을 기다리는 중입니다.",
    });
  });
  return result;
}

