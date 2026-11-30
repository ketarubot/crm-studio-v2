import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  AppError,
  LoopCandidateGenerator,
  acknowledgeWarning,
  approvalView,
  approveRender,
  buildProjectView,
  drainJobs,
  editCandidate,
  listRubrics,
  requestGenerate,
  saveRubric,
  scoreTarget,
  scoresView,
  selectCandidate,
  updateSettings,
  type AiCallRecord,
  type TextModel,
  type TextRequest,
} from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, confirmProductForImages, makeDeps, makeProject, makeUser, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

/** 기준 id마다 같은 점수를 주는 합성 채점기 */
class FakeScorer implements TextModel {
  provider = "fake";
  model = "scorer-1";
  requests: TextRequest[] = [];
  constructor(public score = 80) {}
  async generateJson(req: TextRequest) {
    this.requests.push(req);
    const ids = [...req.system.matchAll(/^- (\w+) /gm)].map((m) => m[1]!);
    const call: AiCallRecord = { purpose: req.purpose, provider: "fake", model: this.model, promptSha256: "f".repeat(64), outcome: "ok" };
    return { data: { criteria: ids.map((id) => ({ id, score: this.score, rationale: `${id} 근거` })) }, calls: [call] };
  }
}

async function setup() {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const scorer = new FakeScorer();
  const deps = { ...makeDeps(db), scorer };
  const { id: rubricId } = await saveRubric(db, user.id, { action: "copy_preset", preset_key: "basic_review" });
  await updateSettings(db, actor, project.id, { scoring: { enabled: true, rubric_id: rubricId, threshold: 70, scope: ["candidates", "assembly"] } });
  const view = () => buildProjectView(db, user.id, project.id);
  return { user, project, actor, scorer, deps, rubricId, view };
}

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );

describe("채점 기준(계정 단위)", () => {
  it("프리셋 복사·수정하면 새 버전(이전 버전은 불변), 남의 기준은 못 고침", async () => {
    const t = await setup();
    const list = await listRubrics(db, t.user.id);
    const r = list.rubrics.find((x) => x.id === t.rubricId)!;
    expect(r.version).toBe(1);
    await saveRubric(db, t.user.id, { action: "update", rubric_id: t.rubricId, body: { name: "수정본", scope: ["candidates"], criteria: r.criteria.slice(0, 2) } });
    const versions = await db.select().from(schema.rubricVersions).where(eq(schema.rubricVersions.rubricId, t.rubricId));
    expect(versions.map((v) => v.version).sort()).toEqual([1, 2]);
    const other = await makeUser(db);
    expect((await errorOf(saveRubric(db, other.id, { action: "update", rubric_id: t.rubricId, body: { name: "x", scope: ["candidates"], criteria: r.criteria.slice(0, 1) } }))).status).toBe(404);
  });
});

describe("후보·조립본 채점(R-07)", () => {
  it("생성 직후 후보마다 따로 자동 채점(호출 3회), 기준 버전·내용 해시·모델 기록", async () => {
    const t = await setup();
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs(t.deps, RUN);
    // order 단계는 copy 대상 기준으로 채점
    const s = await scoresView(db, t.user.id, t.project.id);
    expect(s.scores).toHaveLength(3);
    expect(t.scorer.requests).toHaveLength(3);
    expect(s.scores.every((x) => x.total === 80 && !x.stale && x.rubric_version === 1)).toBe(true);
    const rows = await db.select().from(schema.scores).where(eq(schema.scores.projectId, t.project.id));
    expect(rows.every((r) => r.contentHash.length === 64 && r.rubricContentHash.length === 64 && r.model === "scorer-1")).toBe(true);
  });

  it("후보를 고치거나 기준을 바꾸면 '이전 버전 기준'(stale), 점수선 미만 표시", async () => {
    const t = await setup();
    t.scorer.score = 50;
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs(t.deps, RUN);
    await selectCandidate(db, t.actor, t.project.id, { stage: "order", variant_id: stageOf(await t.view(), "order").generation!.variants[0]!.id, reviewer: "a", note: "b" });
    await requestGenerate(db, t.actor, t.project.id, { stage: "copy" });
    await drainJobs(t.deps, RUN);
    let s = await scoresView(db, t.user.id, t.project.id);
    expect(s.scores.filter((x) => x.stage === "copy").every((x) => x.below_threshold)).toBe(true);
    const v = stageOf(await t.view(), "copy").generation!.variants[1]!;
    await editCandidate(db, t.actor, t.project.id, { stage: "copy", variant_id: v.id, payload: { ...v.payload, subject: "폴드8 혜택 정리" } });
    s = await scoresView(db, t.user.id, t.project.id);
    expect(s.scores.find((x) => x.variant_id === v.id)!.stale).toBe(true);
    const r = (await listRubrics(db, t.user.id)).rubrics.find((x) => x.id === t.rubricId)!;
    await saveRubric(db, t.user.id, { action: "update", rubric_id: t.rubricId, body: { name: r.name, scope: r.scope as ["candidates"], criteria: r.criteria } });
    s = await scoresView(db, t.user.id, t.project.id);
    expect(s.scores.every((x) => x.stale)).toBe(true);
  });

  it("조립본 점수가 점수선보다 낮으면 최종 승인 전 '확인함' 대상", async () => {
    const t = await setup();
    const checker: TextModel = { provider: "f", model: "c", async generateJson(req) { const ids = [...req.user.matchAll(/^- (\S+) \(/gm)].map((m) => m[1]!); return { data: { checks: ids.map((id) => ({ id, status: "pass", evidence: "ok" })), summary: "ok" }, calls: [{ purpose: "x", provider: "f", model: "c", promptSha256: "a".repeat(64), outcome: "ok" }] }; } };
    const deps = { ...t.deps, checker };
    for (const [i, pr] of (await t.view()).products.entries()) await confirmProductForImages(db, deps, t.actor, t.project.id, pr.id, i + 90);
    for (const stage of ["order", "copy", "image"] as const) {
      await requestGenerate(db, t.actor, t.project.id, { stage });
      await drainJobs(deps, RUN);
      if (stage === "image") {
        await approveRender(db, t.actor, t.project.id, { reviewer: "a" });
        await drainJobs(deps, RUN);
      }
      await selectCandidate(db, t.actor, t.project.id, { stage, variant_id: stageOf(await t.view(), stage).generation!.variants[0]!.id, reviewer: "a", note: "b" });
    }
    t.scorer.score = 40;
    const r = await scoreTarget(db, t.scorer, deps.blobs, null, t.actor, t.project.id, { target: { kind: "assembly" } });
    expect(r.total).toBe(40);
    let a = await approvalView(db, deps.blobs, t.user.id, t.project.id);
    const w = a.warnings.find((x) => x.kind === "score")!;
    expect(w.message).toContain("점수선 70점");
    await acknowledgeWarning(db, deps.blobs, t.actor, t.project.id, { target_kind: "score", target_ref: w.target_ref, warning_hash: w.warning_hash, reviewer: "a" });
    a = await approvalView(db, deps.blobs, t.user.id, t.project.id);
    expect(a.warnings.find((x) => x.kind === "score")!.acknowledged).not.toBeNull();
  });

  it("채점을 꺼 두었거나 제공자가 없으면 거부", async () => {
    const t = await setup();
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs({ ...t.deps, scorer: null }, RUN);
    const vid = stageOf(await t.view(), "order").generation!.variants[0]!.id;
    expect((await errorOf(scoreTarget(db, null, t.deps.blobs, null, t.actor, t.project.id, { target: { kind: "candidate", variant_id: vid } }))).status).toBe(503);
    await updateSettings(db, t.actor, t.project.id, { scoring: { enabled: false } });
    expect((await errorOf(scoreTarget(db, t.scorer, t.deps.blobs, null, t.actor, t.project.id, { target: { kind: "candidate", variant_id: vid } }))).message).toContain("채점을 켜야");
    expect(await db.select().from(schema.scores).where(and(eq(schema.scores.projectId, t.project.id)))).toHaveLength(0);
    void LoopCandidateGenerator;
  });
});
