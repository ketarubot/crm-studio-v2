import { afterAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import { ProviderError, buildProjectView, drainJobs, errorLog, promptExport, qualityReport, ragAbReport, requestGenerate, saveFeedback, selectCandidate, approveRender, type AppError } from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, confirmProductForImages, makeDeps, makeProject, makeUser, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

describe("오류 기록(F-39)·프롬프트 내보내기(F-38)", () => {
  it("저장된 job_failed를 최신순으로, 남의 프로젝트는 404", async () => {
    const user = await makeUser(db);
    const project = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    const deps = makeDeps(db);
    deps.generator.failWith = new ProviderError("failed", "AI 제공자가 요청을 거부했습니다.");
    await requestGenerate(db, actor, project.id, { stage: "order" });
    await drainJobs(deps, RUN);
    const log = await errorLog(db, user.id, project.id);
    expect(log.errors).toHaveLength(1);
    expect(log.errors[0]).toMatchObject({ kind: "generate", stage: "order", status: "failed", message: "AI 제공자가 요청을 거부했습니다." });
    const other = await makeUser(db);
    await expect(errorLog(db, other.id, project.id)).rejects.toMatchObject({ status: 404 } satisfies Partial<AppError>);
  });

  it("이미지 후보별 슬롯 프롬프트·실제 보낸 문장·레퍼런스 역할·검사 결과", async () => {
    const user = await makeUser(db);
    const project = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    const deps = makeDeps(db);
    for (const [i, pr] of (await buildProjectView(db, user.id, project.id)).products.entries()) await confirmProductForImages(db, deps, actor, project.id, pr.id, i + 40);
    for (const stage of ["order", "copy", "image"] as const) {
      await requestGenerate(db, actor, project.id, { stage });
      await drainJobs(deps, RUN);
      if (stage !== "image") await selectCandidate(db, actor, project.id, { stage, variant_id: stageOf(await buildProjectView(db, user.id, project.id), stage).generation!.variants[0]!.id, reviewer: "a", note: "b" });
    }
    let out = await promptExport(db, user.id, project.id);
    expect(out.candidates).toHaveLength(3);
    expect(out.candidates[0]!.slots[0]!.sent_prompt).toBeNull();
    await approveRender(db, actor, project.id, { reviewer: "a" });
    await drainJobs(deps, RUN);
    out = await promptExport(db, user.id, project.id);
    const slot = out.candidates[0]!.slots.find((s) => s.sent_prompt)!;
    expect(slot.prompt.length).toBeGreaterThan(0);
    expect(slot.prompt_sha256).toHaveLength(64);
    expect(slot.ai_review?.status).toBe("error"); // 검사기 없음
    expect(Array.isArray(slot.reference_roles)).toBe(true);
  });
});

describe("리포트(F-43, F-44)", () => {
  it("품질·비용·속도: 호출 수·토큰, 같은 response_id는 한 번만, 단가표가 있으면 금액", async () => {
    const user = await makeUser(db);
    const project = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    const deps = makeDeps(db);
    deps.generator.invalid = true;
    await requestGenerate(db, actor, project.id, { stage: "order" }).catch(() => undefined);
    await drainJobs(deps, RUN);
    deps.generator.invalid = false;
    await requestGenerate(db, actor, project.id, { stage: "order" });
    await drainJobs(deps, RUN);
    const vs = stageOf(await buildProjectView(db, user.id, project.id), "order").generation!.variants;
    await saveFeedback(db, actor, project.id, { stage: "order", reviewer: "a", items: [{ variant_id: vs[0]!.id, verdict: "reject", keep: "", change: "", avoid: "x" }] });
    // 복제 프로젝트가 같은 응답을 가진 경우를 흉내: 같은 response_id 기록을 하나 더
    const [c] = await db.select().from(schema.aiCalls).where(and(eq(schema.aiCalls.projectId, project.id), eq(schema.aiCalls.outcome, "ok"))).limit(1);
    const p2 = await makeProject(db, user.id);
    await db.insert(schema.aiCalls).values({ ...c!, id: undefined, projectId: p2.id });
    const r = await qualityReport(db, user.id, { prices: { "fake-1": { input_per_1m: 1000000, output_per_1m: 0 } } });
    expect(r.cost.duplicate_calls_skipped).toBe(1);
    const fake = r.cost.models.find((m) => m.model === "fake-1")!;
    expect(fake.calls).toBe(r.cost.calls);
    expect(fake.amount).toBe(fake.input_tokens);
    expect(r.quality.feedback.reject).toBe(1);
    expect(r.quality.generation_calls).toBeGreaterThan(0);
    expect(r.speed.generation_ms.order.count).toBeGreaterThanOrEqual(1);
    const only = await qualityReport(db, user.id, { projectId: p2.id });
    expect(only.scope.projects).toBe(1);
  });

  it("RAG A/B: ab 묶음의 사람 선택만 비교, 30건 미만이면 보류", async () => {
    const user = await makeUser(db);
    const project = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    const deps = makeDeps(db);
    await requestGenerate(db, actor, project.id, { stage: "order" });
    await drainJobs(deps, RUN);
    // 배정 기록을 직접 넣어 ab 묶음으로 만듦(실제 배정은 rag.test에서 검증)
    const [gen] = await db.select().from(schema.generations).where(and(eq(schema.generations.projectId, project.id), isNull(schema.generations.archivedAt)));
    await db.update(schema.generations).set({ rag: { mode: "ab", arms: [1] } }).where(eq(schema.generations.id, gen!.id));
    const vs = stageOf(await buildProjectView(db, user.id, project.id), "order").generation!.variants;
    await selectCandidate(db, actor, project.id, { stage: "order", variant_id: vs[1]!.id, reviewer: "a", note: "b" });
    const r = await ragAbReport(db, user.id);
    expect(r.generations).toBe(1);
    expect(r.comparable).toBe(1);
    expect(r.ragChosen).toBe(1);
    expect(r.decision).toBe("hold");
    expect(r.arms.rag.candidates).toBe(1);
    expect(r.arms.base.candidates).toBe(2);
  });
});
