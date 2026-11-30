import { eq } from "drizzle-orm";
import { schema, type Db, type DbOrTx } from "@crm/db";
import type { AiCallRecord, BlobStore, CandidateGenerator, Embedder, ImageRenderer, TextModel } from "../ports.js";
import type { JobRow } from "../queue.js";
import type { ProjectRow } from "../project-tx.js";

export interface JobDeps {
  db: Db;
  generator: CandidateGenerator;
  renderer: ImageRenderer;
  blobs: BlobStore;
  /** 이미지 AI 검사용 비전 모델(F-26). 없으면 검사 결과는 error(최종 승인 전 확인 대상) */
  checker?: TextModel | null;
  /** 번역(R-15)과 번역 검증(가능하면 다른 모델) */
  translator?: TextModel | null;
  verifier?: TextModel | null;
  /** 채점(R-07). 켜 둔 경우 생성 직후 후보마다 자동 채점 */
  scorer?: TextModel | null;
  /** 과거 승인 검색(F-14) 임베딩. RAG를 켰는데 과거 기록이 있고 이것이 없으면 "제공자 미설정"으로 실패 */
  embedder?: Embedder | null;
}

/** 과금된 AI 호출 기록. 결과를 버리더라도 남도록 별도로 즉시 저장합니다(4.7). */
export async function recordAiCalls(
  db: DbOrTx,
  job: JobRow,
  calls: AiCallRecord[],
  target: { kind: string; id: string } | null,
): Promise<string[]> {
  if (!calls.length) return [];
  const rows = await db
    .insert(schema.aiCalls)
    .values(
      calls.map((c) => ({
        ownerId: job.ownerId,
        projectId: job.projectId,
        jobId: job.id,
        purpose: c.purpose,
        targetKind: target?.kind ?? null,
        targetId: target?.id ?? null,
        attempt: c.attempt ?? null,
        provider: c.provider,
        model: c.model,
        promptSha256: c.promptSha256,
        responseId: c.responseId ?? null,
        usage: c.usage ?? null,
        outcome: c.outcome,
        errorCode: c.errorCode ?? null,
        durationMs: c.durationMs ?? null,
      })),
    )
    .returning({ id: schema.aiCalls.id });
  return rows.map((r) => r.id);
}

export async function loadJobProject(db: DbOrTx, job: JobRow): Promise<ProjectRow> {
  const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, job.projectId));
  return p!;
}

/** 프로젝트 행을 잠그고 다시 읽습니다(결과 저장 직전) */
export async function lockJobProject(db: DbOrTx, job: JobRow): Promise<ProjectRow> {
  const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, job.projectId)).for("update");
  return p!;
}
