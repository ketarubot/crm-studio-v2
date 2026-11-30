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

export function validatePassword(pw: string): string | null {
  return pw.length >= 8 && pw.length <= 128 ? null : MSG.passwordLength;
}

/** 기존 이메일 형식 아이디인지(F-02) */
export function looksLikeEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim());
}
