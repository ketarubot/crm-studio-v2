import { FeatureError, StageRuleError, PodStructureError, MSG } from "@crm/domain";

/** HTTP로 그대로 내보낼 수 있는 오류. message는 검증된 한국어 문장만 담습니다. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const notFound = (message: string = MSG.notFound) => new AppError(404, message, "not_found");
export const badRequest = (message: string) => new AppError(400, message, "bad_request");
export const conflict = (message: string, code = "conflict") => new AppError(409, message, code);

/** 도메인 규칙 오류를 AppError로 바꿉니다. */
export function toAppError(err: unknown): AppError | null {
  if (err instanceof AppError) return err;
  if (err instanceof StageRuleError) return new AppError(err.status, err.message, "stage_rule");
  if (err instanceof PodStructureError) return new AppError(400, err.message, "pod_structure");
  if (err instanceof FeatureError) return new AppError(400, err.message, "feature");
  return null;
}
