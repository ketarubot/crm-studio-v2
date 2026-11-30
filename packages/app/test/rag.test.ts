import { afterAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import { buildProjectView, drainJobs, requestGenerate, saveFeedback, selectCandidate, updateSettings, type AiCallRecord, type Embedder } from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, makeDeps, makeProject, makeUser, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

/** 글자 수·첫 글자로 만든 합성 임베딩(AI 미호출) */
class FakeEmbedder implements Embedder {
  provider = "fake";
  model = "embed-1";
  batches: string[][] = [];
  async embed(texts: string[], purpose: string) {
    this.batches.push(texts);
    const call: AiCallRecord = { purpose, provider: "fake", model: this.model, promptSha256: "e".repeat(64), outcome: "ok" };
    return { vectors: texts.map((t) => [t.length % 7, t.charCodeAt(0) % 5, 1]), calls: [call] };
  }
}

async function finishedOrder(ownerId: string) {
  const project = await makeProject(db, ownerId);
  const actor = { ownerId, actorUserId: ownerId };
  const deps = makeDeps(db);
  await requestGenerate(db, actor, project.id, { stage: "order" });
  await drainJobs(deps, RUN);
  const view = await buildProjectView(db, ownerId, project.id);
  const vs = stageOf(view, "order").generation!.variants;
  await saveFeedback(db, actor, project.id, { stage: "order", reviewer: "a", items: [{ variant_id: vs[1]!.id, verdict: "reject", keep: "", change: "", avoid: "혜택 POD를 맨 뒤로 보내지 말 것" }] });
  await selectCandidate(db, actor, project.id, { stage: "order", variant_id: vs[0]!.id, reviewer: "a", note: "b" });
  return project;
}

describe("과거 승인 검색(F-14)", () => {
  it("off면 아무것도 하지 않고, 과거 기록이 없으면 임베딩 없이 건너뜀", async () => {
    const user = await makeUser(db);
    const project = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    const embedder = new FakeEmbedder();
    const deps = { ...makeDeps(db), embedder };
    await updateSettings(db, actor, project.id, { rag_mode: "on" });
    await requestGenerate(db, actor, project.id, { stage: "order" });
    await drainJobs(deps, RUN);
    expect(embedder.batches).toHaveLength(0);
    const [gen] = await db.select().from(schema.generations).where(and(eq(schema.generations.projectId, project.id), isNull(schema.generations.archivedAt)));
    expect((gen!.rag as { skipped: string }).skipped).toBe("no_history");
    expect(deps.generator.calls[0]!.rag ?? null).toBeNull();
  });

  it("on: 다른 프로젝트의 승인·주의 문서를 색인해 모든 후보에 예시, 다시 생성하면 바뀐 문서만 임베딩", async () => {
    const user = await makeUser(db);
    await finishedOrder(user.id);
    const project = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    const embedder = new FakeEmbedder();
    const deps = { ...makeDeps(db), embedder };
    await updateSettings(db, actor, project.id, { rag_mode: "on" });
    await requestGenerate(db, actor, project.id, { stage: "order" });
    await drainJobs(deps, RUN);
    // 색인 1묶음(승인 1 + 주의 1) + 질의 1
    expect(embedder.batches.map((b) => b.length)).toEqual([2, 1]);
    const input = deps.generator.calls[0]!;
    expect(input.rag!.positions).toEqual([0, 1, 2]);
    expect(input.rag!.section).toContain("혜택 POD를 맨 뒤로");
    const calls = await db.select().from(schema.aiCalls).where(eq(schema.aiCalls.projectId, project.id));
    expect(calls.filter((c) => c.purpose.startsWith("rag.")).map((c) => c.purpose).sort()).toEqual(["rag.index", "rag.query"]);

    // 다시 생성: 원본이 그대로면 질의만
    await requestGenerate(db, actor, project.id, { stage: "order" });
    await drainJobs(deps, RUN);
    expect(embedder.batches.map((b) => b.length)).toEqual([2, 1, 1]);
    // 다른 계정의 문서는 보이지 않음
    const docs = await db.select().from(schema.ragDocuments).where(eq(schema.ragDocuments.ownerId, user.id));
    expect(docs.every((d) => d.projectId !== project.id && d.locale === "ko-KR")).toBe(true);
  });

  it("ab: 무작위 1~2안에만 예시, 배정은 generations.rag에 기록. 임베딩 모델이 없으면 제공자 미설정으로 실패", async () => {
    const user = await makeUser(db);
    await finishedOrder(user.id);
    const project = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    await updateSettings(db, actor, project.id, { rag_mode: "ab" });
    const deps = { ...makeDeps(db), embedder: new FakeEmbedder() };
    await requestGenerate(db, actor, project.id, { stage: "order" });
    await drainJobs(deps, RUN);
    const arms = deps.generator.calls[0]!.rag!.positions;
    expect(arms.length).toBeGreaterThanOrEqual(1);
    expect(arms.length).toBeLessThanOrEqual(2);
    const [gen] = await db.select().from(schema.generations).where(and(eq(schema.generations.projectId, project.id), isNull(schema.generations.archivedAt)));
    expect((gen!.rag as { arms: number[] }).arms).toEqual(arms);

    const p2 = await makeProject(db, user.id);
    await updateSettings(db, actor, p2.id, { rag_mode: "on" });
    await requestGenerate(db, actor, p2.id, { stage: "order" });
    await drainJobs(makeDeps(db), RUN);
    const view = await buildProjectView(db, user.id, p2.id);
    expect(view.job?.status).toBe("failed");
    expect(view.job?.message).toBe("AI 제공자가 설정되지 않았습니다.");
  });
});
