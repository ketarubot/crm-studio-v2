import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * 정규화 JSON: 객체 키를 정렬하고 문자열을 NFC로 맞춥니다. undefined 값의 키는 뺍니다.
 * 지문·내용 해시·경고 해시는 모두 이 함수를 거칩니다.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === "string") return value.normalize("NFC");
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("정규화 JSON에 유한하지 않은 숫자가 있습니다.");
    return value;
  }
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : normalize(v)));
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key.normalize("NFC")] = normalize(v);
    }
    return out;
  }
  throw new Error(`정규화 JSON에 쓸 수 없는 값입니다: ${typeof value}`);
}

export function sha256Hex(input: string | Uint8Array): string {
  return bytesToHex(sha256(typeof input === "string" ? utf8ToBytes(input) : input));
}

export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
