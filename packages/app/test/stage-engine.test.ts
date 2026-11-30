import { afterAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  AppError,
  ProviderError,
  buildProjectView,
  drainJobs,
  listHistory,
  requestGenerate,
  selectCandidate,
} from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, confirmProductForImages, makeDeps, makeProject, makeUser, onePodInput, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

async function setup() {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const deps = makeDeps(db);
  const view = () => buildProjectView(db, user.id, project.id);
  const generate = async (stage: "order" | "copy" | "image", extra: Record<string, unknown> = {}) => {
    await requestGenerate(db, actor, project.id, { stage, ...extra });
    await drainJobs(deps, RUN);
    return view();
  };
  const select = async (stage: "order" | "copy" | "image", position = 0) => {
    const v = await view();
    const variant = stageOf(v, stage).generation!.variants[position]!;
    await selectCandidate(db, actor, project.id, { stage, variant_id: variant.id, reviewer: "김검수", note: `${position + 1}안이 좋음` });
    return view();
  };
  return { user, project, actor, deps, view, generate, select };
}

async function errorOf(p: Promise<unknown>): Promise<AppError> {
  return p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );
}

describe("단계 엔진: 생성 → 선택 흐름", () => {
  it("order 생성 → 202 작업 → 워커가 후보 3개 저장 → 사람 선택 → copy가 열림(자동 진행 없음)", async () => {
    const t = await setup();
    let v = await t.view();
    expect(v.stages.map((s) => s.status)).toEqual(["ready", "locked", "locked"]);

    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    v = await t.view();
    expect(stageOf(v, "order").status).toBe("generating");
    expect(v.job?.status).toBe("queued");

    await drainJobs(t.deps, RUN);
    v = await t.view();
    expect(stageOf(v, "order").status).toBe("awaiting_selection");
    expect(stageOf(v, "order").generation!.variants).toHaveLength(3);
    expect(v.job?.status).toBe("completed");

    v = await t.select("order", 1);
    expect(v.stages.map((s) => s.status)).toEqual(["selected", "ready", "locked"]);
    // 다음 단계는 자동으로 시작하지 않음
    expect(stageOf(v, "copy").generation).toBeNull();
  });

  it("copy·image까지: image는 생성형 모드에서 designed(프롬프트 검수 대기)로 끝나고 선택 불가", async () => {
    const t = await setup();
    await t.generate("order");
    await t.select("order");
    await t.generate("copy");
    await t.select("copy", 2);
    for (const [i, pr] of (await t.view()).products.entries()) await confirmProductForImages(db, t.deps, t.actor, t.project.id, pr.id, i);
    const v = await t.generate("image");
    expect(stageOf(v, "image").status).toBe("designed");
    const variant = stageOf(v, "image").generation!.variants[0]!;
    const err = await errorOf(selectCandidate(db, t.actor, t.project.id, { stage: "image", variant_id: variant.id, reviewer: "a", note: "b" }));
    expect(err.message).toBe("생성이 끝난 뒤에 선택할 수 있습니다.");
  });

  it("앞 단계를 선택하지 않으면 생성 거부(400)", async () => {
    const t = await setup();
    const err = await errorOf(requestGenerate(db, t.actor, t.project.id, { stage: "copy" }));
    expect(err.status).toBe(400);
    expect(err.message).toBe("순서 단계에서 사람이 먼저 선택해야 합니다.");
  });

  it("작업 중에는 프로젝트 변경 요청을 거부(409)", async () => {
    const t = await setup();
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    const err = await errorOf(requestGenerate(db, t.actor, t.project.id, { stage: "order" }));
    expect(err.status).toBe(409);
    expect(err.message).toBe("AI 생성 중입니다. 완료 후 다시 시도하세요.");
  });

  it("다른 사용자의 프로젝트는 404(존재 여부를 숨김)", async () => {
    const t = await setup();
    const stranger = await makeUser(db);
    const err = await errorOf(buildProjectView(db, stranger.id, t.project.id));
    expect(err.status).toBe(404);
    const err2 = await errorOf(requestGenerate(db, { ownerId: stranger.id, actorUserId: stranger.id }, t.project.id, { stage: "order" }));
    expect(err2.status).toBe(404);
  });

  it("expected_revision이 다르면 409", async () => {
    const t = await setup();
    const err = await errorOf(requestGenerate(db, t.actor, t.project.id, { stage: "order", expected_revision: 999 }));
    expect(err.status).toBe(409);
  });
});

describe("라운드 보관과 무효화", () => {
  it("copy 재생성 → 이전 copy 생성은 라운드로 보관, 선택 취소, order 선택은 유지", async () => {
    const t = await setup();
    await t.generate("order");
    await t.select("order");
    const first = await t.generate("copy");
    await t.select("copy");
    const firstGenId = stageOf(first, "copy").generation!.id;

    const v = await t.generate("copy", { feedback: "더 짧게" });
    expect(stageOf(v, "copy").generation!.round).toBe(2);
    expect(stageOf(v, "copy").generation!.id).not.toBe(firstGenId);
    expect(stageOf(v, "copy").selection).toBeNull();
    expect(stageOf(v, "order").status).toBe("selected");
    expect(v.rounds).toEqual([expect.objectContaining({ id: firstGenId, stage: "copy", round: 1 })]);

    const [archived] = await db.select().from(schema.generations).where(eq(schema.generations.id, firstGenId));
    expect(archived!.archivedReason).toBe("단계를 다시 생성했습니다.");
    // 보관된 라운드의 후보는 지워지지 않음
    const oldVariants = await db.select().from(schema.variants).where(eq(schema.variants.generationId, firstGenId));
    expect(oldVariants).toHaveLength(3);
    // 재생성 자유 의견이 맥락으로 들어감
    expect(t.deps.generator.calls.at(-1)!.context).toMatchObject({ generation_feedback: "더 짧게" });
  });

  it("order 선택을 바꾸면 copy는 보관되고 선택 이력이 남음", async () => {
    const t = await setup();
    await t.generate("order");
    await t.select("order", 0);
    await t.generate("copy");
    await t.select("copy", 0);
    const v = await t.select("order", 2);
    expect(stageOf(v, "copy").generation).toBeNull();
    expect(stageOf(v, "copy").status).toBe("ready");
    const sels = await db.select().from(schema.selections).where(eq(schema.selections.projectId, t.project.id));
    expect(sels.filter((s) => s.revokedAt)).toHaveLength(2); // 이전 order 선택, copy 선택
    expect(sels.filter((s) => !s.revokedAt).map((s) => s.stage)).toEqual(["order"]);
    const history = await listHistory(db, t.user.id, t.project.id);
    expect(history.filter((e) => e.event === "select")).toHaveLength(3);
  });

  it("앞 단계 선택이 바뀐 사이에 끝난 결과는 의존성 지문이 달라 만료로 판정", async () => {
    const t = await setup();
    await t.generate("order");
    await t.select("order", 0);
    await t.generate("copy");
    // 브리프를 DB에서 직접 바꿔 지문을 바꿈(브리프 수정 API는 3단계)
    await db.update(schema.projects).set({ briefHash: "changed" }).where(eq(schema.projects.id, t.project.id));
    const v = await t.view();
    expect(stageOf(v, "order").status).toBe("expired");
    expect(stageOf(v, "copy").status).toBe("locked");
    expect(stageOf(v, "copy").message).toBe("순서 단계의 선택이 만료되었습니다. 다시 선택하세요.");
  });
});

describe("POD 1개: 순서 단계 건너뜀", () => {
  it("프로젝트를 만들 때 시스템이 순서를 자동 선택하고, copy를 바로 생성할 수 있음", async () => {
    const user = await makeUser(db);
    const p = await makeProject(db, user.id, onePodInput());
    const actor = { ownerId: user.id, actorUserId: user.id };
    let v = await buildProjectView(db, user.id, p.id);
    expect(stageOf(v, "order").status).toBe("skipped");
    expect(stageOf(v, "order").selection?.auto).toBe(true);
    expect(stageOf(v, "copy").status).toBe("ready");
    const err = await errorOf(requestGenerate(db, actor, p.id, { stage: "order" }));
    expect(err.message).toContain("건너뜁니다");

    const deps = makeDeps(db);
    await requestGenerate(db, actor, p.id, { stage: "copy" });
    await drainJobs(deps, RUN);
    v = await buildProjectView(db, user.id, p.id);
    expect(stageOf(v, "copy").generation!.variants).toHaveLength(3);
  });
});

describe("AI 호출 출처 기록(4.7)", () => {
  it("검증에 실패한 호출까지 모든 과금 호출을 기록하고, 결과는 저장하지 않음", async () => {
    const t = await setup();
    t.deps.generator.invalid = true;
    const v = await t.generate("order");
    expect(stageOf(v, "order").status).toBe("failed");
    expect(v.job?.status).toBe("failed");
    expect(v.job?.error).toContain("검증을 통과하지 못했습니다");
    const calls = await db.select().from(schema.aiCalls).where(eq(schema.aiCalls.projectId, t.project.id));
    expect(calls).toHaveLength(4);
    expect(calls.filter((c) => c.outcome === "invalid")).toHaveLength(1);
    expect(calls.every((c) => c.targetKind === "generation" && c.promptSha256 && c.model === "fake-1")).toBe(true);
    const variants = await db.select().from(schema.variants).where(eq(schema.variants.projectId, t.project.id));
    expect(variants).toHaveLength(0);
    const history = await listHistory(db, t.user.id, t.project.id);
    expect(history.find((e) => e.event === "job_failed")?.payload).toMatchObject({ status: "failed" });
  });

  it("제공자 429는 waiting_retry, 원본 오류 문자열은 저장하지 않음", async () => {
    const t = await setup();
    t.deps.generator.failWith = new ProviderError("rate_limited", "secret-key-123 원본 오류", [
      { purpose: "generate.order", provider: "fake", model: "fake-1", promptSha256: "h", outcome: "rate_limited", errorCode: "429" },
    ]);
    const v = await t.generate("order");
    expect(v.job?.status).toBe("waiting_retry");
    expect(stageOf(v, "order").status).toBe("waiting_retry");
    expect(JSON.stringify(v)).not.toContain("secret-key-123");
    const events = await listHistory(db, t.user.id, t.project.id);
    expect(JSON.stringify(events)).not.toContain("secret-key-123");
    const calls = await db.select().from(schema.aiCalls).where(eq(schema.aiCalls.projectId, t.project.id));
    expect(calls.map((c) => c.outcome)).toEqual(["rate_limited"]);
  });

  it("AI 호출 중에 입력이 바뀌면 결과를 버리고 '작업 입력이 변경되었습니다.'", async () => {
    const t = await setup();
    t.deps.generator.during = async () => {
      await db.update(schema.projects).set({ briefHash: "changed-during-call" }).where(eq(schema.projects.id, t.project.id));
    };
    const v = await t.generate("order");
    expect(v.job?.status).toBe("failed");
    expect(v.job?.error).toBe("작업 입력이 변경되었습니다.");
    const variants = await db
      .select()
      .from(schema.variants)
      .where(and(eq(schema.variants.projectId, t.project.id), isNull(schema.variants.replacedAt)));
    expect(variants).toHaveLength(0);
  });
});
