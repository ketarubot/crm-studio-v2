/**
 * 과거 승인 검색(F-14). 생성 작업 안에서만 동기화합니다.
 * - 같은 소유자의 다른 프로젝트에서, 같은 단계·같은 로케일 문서만 다룹니다.
 * - 원본(선택·피드백)과 지금 색인을 내용 해시로 비교해 사라진 문서는 retired_at으로 닫고, 새 문서만 임베딩합니다.
 * - 과거 기록이 없으면 임베딩 호출 없이 건너뜁니다.
 */
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { schema, type Db } from "@crm/db";
import {
  MSG,
  RAG_EMBED_BATCH,
  approvedDoc,
  cautionDoc,
  ragArms,
  ragContentHash,
  ragPromptSection,
  ragQueryText,
  rankRagDocs,
  type RagMode,
  type RagSourceDoc,
  type Stage,
} from "@crm/domain";
import { ProviderError, type AiCallRecord, type Embedder } from "./ports.js";

export interface RagInfo {
  mode: RagMode;
  arms: number[];
  examples: { id: string; kind: "approved" | "caution"; score: number }[];
  indexed: number;
  retired: number;
  embed_calls: number;
  skipped: "no_history" | "no_match" | null;
}

/** 원본 행에서 지금 있어야 할 문서 목록(같은 소유자·다른 프로젝트·같은 단계·같은 로케일) */
export async function collectRagSources(db: Db, ownerId: string, excludeProjectId: string, stage: Stage, locale: string): Promise<RagSourceDoc[]> {
  const persona = sql<string | null>`${schema.projects.brief} ->> 'persona'`;
  const own = and(eq(schema.projects.ownerId, ownerId), ne(schema.projects.id, excludeProjectId), eq(schema.projects.baseLocale, locale));
  const sel = await db
    .select({ id: schema.selections.id, projectId: schema.selections.projectId, title: schema.variants.title, payload: schema.variants.payload, persona })
    .from(schema.selections)
    .innerJoin(schema.variants, eq(schema.variants.id, schema.selections.variantId))
    .innerJoin(schema.projects, eq(schema.projects.id, schema.selections.projectId))
    .where(and(own, eq(schema.selections.stage, stage), isNull(schema.selections.revokedAt), eq(schema.selections.auto, false)));
  const fb = await db
    .select({ id: schema.feedback.id, projectId: schema.feedback.projectId, verdict: schema.feedback.verdict, change: schema.feedback.change, avoid: schema.feedback.avoid, payload: schema.variants.payload, persona })
    .from(schema.feedback)
    .innerJoin(schema.variants, eq(schema.variants.id, schema.feedback.variantId))
    .innerJoin(schema.projects, eq(schema.projects.id, schema.feedback.projectId))
    .where(and(own, eq(schema.feedback.stage, stage), inArray(schema.feedback.verdict, ["reject", "revise"])));
  const docs: RagSourceDoc[] = sel.map((s) =>
    approvedDoc({ stage, locale, persona: s.persona, projectId: s.projectId, selectionId: s.id, title: s.title, payload: s.payload as Record<string, unknown> }),
  );
  for (const f of fb) {
    const d = cautionDoc({ stage, locale, persona: f.persona, projectId: f.projectId, feedbackId: f.id, verdict: f.verdict, change: f.change, avoid: f.avoid, payload: f.payload as Record<string, unknown> });
    if (d) docs.push(d);
  }
  return docs;
}

/** 지금 원본과 색인을 맞춥니다. 바뀐(새) 문서만 임베딩. 호출 기록은 onCalls로 즉시 넘깁니다. */
export async function syncRagIndex(
  db: Db,
  embedder: Embedder,
  ownerId: string,
  excludeProjectId: string,
  stage: Stage,
  locale: string,
  sources: RagSourceDoc[],
  onCalls: (calls: AiCallRecord[]) => Promise<void>,
): Promise<{ indexed: number; retired: number; calls: number }> {
  const active = await db
    .select({ id: schema.ragDocuments.id, sourceRef: schema.ragDocuments.sourceRef, contentHash: schema.ragDocuments.contentHash, model: schema.ragDocuments.model })
    .from(schema.ragDocuments)
    .where(
      and(
        eq(schema.ragDocuments.ownerId, ownerId),
        ne(schema.ragDocuments.projectId, excludeProjectId),
        eq(schema.ragDocuments.stage, stage),
        eq(schema.ragDocuments.locale, locale),
        isNull(schema.ragDocuments.retiredAt),
      ),
    );
  const want = new Map(sources.map((d) => [`${d.sourceRef}|${ragContentHash(d)}`, d]));
  // 임베딩 모델이 바뀐 문서도 다시 만듭니다(다른 모델의 벡터끼리는 비교하지 않음)
  const stale = active.filter((a) => !want.has(`${a.sourceRef}|${a.contentHash}`) || a.model !== embedder.model);
  const keep = new Set(active.filter((a) => !stale.includes(a)).map((a) => `${a.sourceRef}|${a.contentHash}`));
  if (stale.length) {
    await db
      .update(schema.ragDocuments)
      .set({ retiredAt: sql`now()` })
      .where(and(inArray(schema.ragDocuments.id, stale.map((s) => s.id)), isNull(schema.ragDocuments.retiredAt)));
  }
  const fresh = [...want.entries()].filter(([k]) => !keep.has(k)).map(([, d]) => d);
  let calls = 0;
  for (let i = 0; i < fresh.length; i += RAG_EMBED_BATCH) {
    const batch = fresh.slice(i, i + RAG_EMBED_BATCH);
    let out: { vectors: number[][]; calls: AiCallRecord[] };
    try {
      out = await embedder.embed(batch.map((d) => d.content), "rag.index");
    } catch (err) {
      if (err instanceof ProviderError) await onCalls(err.calls);
      throw err;
    }
    await onCalls(out.calls);
    calls += out.calls.length;
    await db
      .insert(schema.ragDocuments)
      .values(
        batch.map((d, j) => ({
          ownerId,
          projectId: d.projectId,
          kind: d.kind,
          stage: d.stage,
          locale: d.locale,
          persona: d.persona,
          sourceRef: d.sourceRef,
          content: d.content,
          contentHash: ragContentHash(d),
          embedding: out.vectors[j]!,
          model: embedder.model,
        })),
      )
      .onConflictDoNothing();
  }
  return { indexed: fresh.length, retired: stale.length, calls };
}

/**
 * 생성 작업 안에서 RAG를 준비합니다. off이면 null.
 * 예시를 넣을 자리(on: 전부, ab: 무작위 1~2안)를 정하고, 질의 1번으로 approved 3·caution 2를 고릅니다.
 */
export async function prepareRag(
  db: Db,
  embedder: Embedder | null | undefined,
  input: {
    mode: RagMode;
    ownerId: string;
    projectId: string;
    stage: Stage;
    locale: string;
    count: number;
    brief: Record<string, unknown>;
    selected: Partial<Record<Stage, Record<string, unknown>>>;
  },
  onCalls: (calls: AiCallRecord[]) => Promise<void>,
  rand: () => number = Math.random,
): Promise<{ info: RagInfo; prompt: { positions: number[]; section: string } | null } | null> {
  if (input.mode === "off") return null;
  const arms = ragArms(input.mode, input.count, rand);
  const info: RagInfo = { mode: input.mode, arms, examples: [], indexed: 0, retired: 0, embed_calls: 0, skipped: null };
  const sources = await collectRagSources(db, input.ownerId, input.projectId, input.stage, input.locale);
  if (!sources.length) {
    // 과거 기록이 없으면 건너뜁니다(임베딩 호출 없음). 남은 색인은 닫습니다.
    await db
      .update(schema.ragDocuments)
      .set({ retiredAt: sql`now()` })
      .where(
        and(
          eq(schema.ragDocuments.ownerId, input.ownerId),
          ne(schema.ragDocuments.projectId, input.projectId),
          eq(schema.ragDocuments.stage, input.stage),
          eq(schema.ragDocuments.locale, input.locale),
          isNull(schema.ragDocuments.retiredAt),
        ),
      );
    return { info: { ...info, skipped: "no_history" }, prompt: null };
  }
  if (!embedder) throw new ProviderError("not_configured", MSG.providerNotConfigured);
  const sync = await syncRagIndex(db, embedder, input.ownerId, input.projectId, input.stage, input.locale, sources, onCalls);
  let q: { vectors: number[][]; calls: AiCallRecord[] };
  try {
    q = await embedder.embed([ragQueryText(input.brief as never, input.selected)], "rag.query");
  } catch (err) {
    if (err instanceof ProviderError) await onCalls(err.calls);
    throw err;
  }
  await onCalls(q.calls);
  const docs = await db
    .select()
    .from(schema.ragDocuments)
    .where(
      and(
        eq(schema.ragDocuments.ownerId, input.ownerId),
        ne(schema.ragDocuments.projectId, input.projectId),
        eq(schema.ragDocuments.stage, input.stage),
        eq(schema.ragDocuments.locale, input.locale),
        eq(schema.ragDocuments.model, embedder.model),
        isNull(schema.ragDocuments.retiredAt),
      ),
    );
  const ranked = rankRagDocs(
    q.vectors[0]!,
    docs.map((d) => ({ id: d.id, kind: d.kind as "approved" | "caution", persona: d.persona, content: d.content, embedding: (d.embedding as number[]) ?? [] })),
    ((input.brief as { persona?: string }).persona as string) ?? null,
  );
  const section = ragPromptSection(ranked);
  const out: RagInfo = {
    ...info,
    examples: ranked.map((r) => ({ id: r.id, kind: r.kind, score: r.score })),
    indexed: sync.indexed,
    retired: sync.retired,
    embed_calls: sync.calls + q.calls.length,
    skipped: section ? null : "no_match",
  };
  return { info: out, prompt: section && arms.length ? { positions: arms, section } : null };
}
