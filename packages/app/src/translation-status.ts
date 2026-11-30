import { and, eq, isNull } from "drizzle-orm";
import { schema, type DbOrTx } from "@crm/db";
import { canonicalHash } from "@crm/domain";
import type { AssemblyRow } from "./assembly.js";

export interface TranslationState {
  locale: string;
  translationId: string | null;
  /** slot_key → 번역문(메일 제목 $subject, alt는 {pod_id}/$alt 포함) */
  texts: Record<string, string> | null;
  contentHash: string | null;
  confirmed: boolean;
  stale: boolean;
  unresolved: { segmentId: string; slotKey: string; issues: unknown[] }[];
}

/** 언어별 번역 내용 해시(확인 기록과 비교) */
export function translationContentHash(segments: { slotKey: string; text: string | null }[]): string {
  return canonicalHash(Object.fromEntries([...segments].sort((a, b) => (a.slotKey < b.slotKey ? -1 : 1)).map((s) => [s.slotKey, s.text ?? ""])));
}

/** 대상 언어마다 현재 번역·확인 상태(R-15). 확인 기록은 내용 해시가 같아야 유효합니다. */
export async function translationStates(db: DbOrTx, projectId: string, asm: AssemblyRow | null, locales: string[]): Promise<TranslationState[]> {
  const out: TranslationState[] = [];
  for (const locale of locales) {
    const [tr] = asm
      ? await db
          .select()
          .from(schema.translations)
          .where(and(eq(schema.translations.projectId, projectId), eq(schema.translations.locale, locale), eq(schema.translations.assemblyId, asm.id), isNull(schema.translations.archivedAt)))
      : [];
    if (!tr) {
      out.push({ locale, translationId: null, texts: null, contentHash: null, confirmed: false, stale: false, unresolved: [] });
      continue;
    }
    const segs = await db.select().from(schema.translationSegments).where(eq(schema.translationSegments.translationId, tr.id));
    // 조립 원문이 바뀐 구간은 stale(B5)
    const current = await currentSources(db, asm!);
    for (const sg of segs) if (current[sg.slotKey] !== undefined && current[sg.slotKey] !== sg.sourceText) sg.status = "stale";
    const [conf] = await db
      .select()
      .from(schema.translationConfirmations)
      .where(and(eq(schema.translationConfirmations.translationId, tr.id), isNull(schema.translationConfirmations.revokedAt)));
    const hash = translationContentHash(segs);
    const stale = segs.some((s) => s.status === "stale");
    out.push({
      locale,
      translationId: tr.id,
      texts: Object.fromEntries(segs.map((s) => [s.slotKey, s.text ?? ""])),
      contentHash: hash,
      confirmed: !!conf && conf.contentHash === hash && !stale,
      stale,
      unresolved: segs
        .filter((s) => s.status === "issue")
        .map((s) => ({ segmentId: s.id, slotKey: s.slotKey, issues: [...((s.deterministicIssues as unknown[]) ?? []), ...((s.aiIssues as unknown[]) ?? [])] })),
    });
  }
  return out;
}

/** 조립본의 현재 원문(번역 대상): 메일 제목, 카피 슬롯, 자유 배치 POD의 alt */
export async function currentSources(db: DbOrTx, asm: AssemblyRow): Promise<Record<string, string>> {
  const slots = await db.select().from(schema.assemblySlots).where(and(eq(schema.assemblySlots.assemblyId, asm.id), eq(schema.assemblySlots.kind, "copy")));
  const pods = await db.select().from(schema.assemblyPods).where(eq(schema.assemblyPods.assemblyId, asm.id));
  const out: Record<string, string> = {};
  for (const s of slots) if ((s.text ?? "").trim()) out[s.slotKey] = s.text ?? "";
  for (const p of pods) if (p.mode === "free" && (p.altText ?? "").trim()) out[`${p.podId}/$alt`] = p.altText ?? "";
  return out;
}
