import { MSG } from "./messages.js";

const NICKNAME_RE = /^[\p{L}\p{N}_-]{2,20}$/u;

/** 표시용 닉네임: NFKC 정규화 + 앞뒤 공백 제거 */
export function normalizeNickname(raw: string): string {
  return raw.normalize("NFKC").trim();
}

/** 중복 비교 키: NFKC + 소문자(대소문자 구분 없음) */
export function nicknameKey(raw: string): string {
  return normalizeNickname(raw).toLowerCase();
}

export function validateNickname(raw: string): string | null {
  return NICKNAME_RE.test(normalizeNickname(raw)) ? null : MSG.nicknameInvalid;
}

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

/** 비밀번호 규칙 목록(서버 검증과 화면의 즉시 표시가 같은 규칙을 씀) */
export function passwordChecks(pw: string): { id: "min" | "max"; label: string; ok: boolean }[] {
  return [
    { id: "min", label: `${PASSWORD_MIN}자 이상`, ok: pw.length >= PASSWORD_MIN },
    { id: "max", label: `${PASSWORD_MAX}자 이하`, ok: pw.length <= PASSWORD_MAX },
  ];
}

export function validatePassword(pw: string): string | null {
  return passwordChecks(pw).every((c) => c.ok) ? null : MSG.passwordLength;
}

/** 기존 이메일 형식 아이디인지(F-02) */
export function looksLikeEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim());
}
