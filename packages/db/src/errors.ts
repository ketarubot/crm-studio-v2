/** PostgreSQL 오류 코드 판별(원본 메시지는 사용자에게 보내지 않습니다) */
export function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}
export function pgConstraint(err: unknown): string | undefined {
  const e = err as { constraint?: string; cause?: { constraint?: string } };
  return e?.constraint ?? e?.cause?.constraint;
}
export const isUniqueViolation = (err: unknown) => pgCode(err) === "23505";
