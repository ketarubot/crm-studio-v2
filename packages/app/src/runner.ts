import { MSG } from "@crm/domain";
import { JobFailure, runGenerateJob } from "./handlers/generate.js";
import { runCheckImageJob, runRegenerateImageJob, runRenderJob } from "./handlers/render.js";
import type { JobDeps } from "./handlers/common.js";
import { runTranslateJob } from "./translations.js";
import { JobSupersededError, claimNextJob, extendLease, failJob, type JobRow } from "./queue.js";

export type { JobDeps };

const HANDLERS: Record<string, (deps: JobDeps, job: JobRow) => Promise<void>> = {
  generate: runGenerateJob,
  render: runRenderJob,
  check_image: runCheckImageJob,
  regenerate_image: runRegenerateImageJob,
  translate: runTranslateJob,
};

export interface RunnerOptions {
  workerId: string;
  leaseMs: number;
  /** 원본 오류를 운영 로그로만 보냅니다(응답·DB에는 남기지 않음, 원칙 6) */
  logError?: (err: unknown, job: JobRow) => void;
}

/** 작업 하나를 실행합니다. 실패는 검증된 메시지로만 기록합니다. */
export async function runJob(deps: JobDeps, job: JobRow, opts: RunnerOptions): Promise<void> {
  const handler = HANDLERS[job.kind];
  const heartbeat = setInterval(() => void extendLease(deps.db, job, opts.leaseMs).catch(() => undefined), Math.max(1000, opts.leaseMs / 3));
  try {
    if (!handler) throw new JobFailure("failed", "지원하지 않는 작업입니다.", "unknown_kind");
    await handler(deps, job);
  } catch (err) {
    if (err instanceof JobFailure) {
      await failJob(deps.db, job, err.kind, err.message, err.code);
    } else if (err instanceof JobSupersededError) {
      // 입력이 바뀌었거나 새 토큰으로 재개됨: 아직 이 토큰의 실행이면 실패로 남깁니다(이미 바뀌었으면 failJob이 아무것도 하지 않음).
      await failJob(deps.db, job, "failed", MSG.jobInputChanged, "input_changed");
    } else {
      opts.logError?.(err, job);
      await failJob(deps.db, job, "failed", MSG.internal, "internal");
    }
  } finally {
    clearInterval(heartbeat);
  }
}

/** 대기 작업이 없을 때까지 처리합니다(테스트와 워커 루프에서 사용). 처리한 작업 수를 돌려줍니다. */
export async function drainJobs(deps: JobDeps, opts: RunnerOptions): Promise<number> {
  let n = 0;
  for (;;) {
    const job = await claimNextJob(deps.db, opts.workerId, opts.leaseMs);
    if (!job) return n;
    await runJob(deps, job, opts);
    n++;
  }
}
