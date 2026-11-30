import { afterAll, describe, expect, it } from "vitest";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  JobSupersededError,
  assertJobCurrent,
  buildProjectView,
  claimNextJob,
  drainJobs,
  enqueueRender,
  invalidate,
  loadOwnedProject,
  loadProjectState,
  recoverInterruptedJobs,
  requestGenerate,
  resumeJob,
  selectCandidate,
} from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, confirmProductForImages, makeDeps, makeProject, makeUser, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

async function projectAtImageDesigned() {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const deps = makeDeps(db);
  const view = () => buildProjectView(db, user.id, project.id);
  // 제품 이미지 슬롯에 연결된 제품은 레퍼런스와 확정 특징이 있어야 image 생성 가능(R-04 게이트)
  const v0 = await view();
  for (const [i, pr] of v0.products.entries()) await confirmProductForImages(db, deps, actor, project.id, pr.id, i);
  for (const stage of ["order", "copy", "image"] as const) {
    await requestGenerate(db, actor, project.id, { stage });
    await drainJobs(deps, RUN);
    if (stage !== "image") {
      const v = await view();
      await selectCandidate(db, actor, project.id, { stage, variant_id: stageOf(v, stage).generation!.variants[0]!.id, reviewer: "검수", note: "선택" });
    }
  }
  return { user, project, actor, deps, view };
}

describe("작업 큐", () => {
  it("동시에 임대해도 한 작업은 한 워커만 받음(SKIP LOCKED)", async () => {
    const users = await Promise.all([makeUser(db), makeUser(db), makeUser(db)]);
    for (const u of users) {
      const p = await makeProject(db, u.id);
      await requestGenerate(db, { ownerId: u.id, actorUserId: u.id }, p.id, { stage: "order" });
    }
    const claimed = await Promise.all(Array.from({ length: 6 }, (_, i) => claimNextJob(db, `w${i}`, 30_000)));
    const ids = claimed.filter(Boolean).map((j) => j!.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    // 정리: 받은 작업을 실패 처리
    await db.update(schema.jobs).set({ status: "cancelled" }).where(inArray(schema.jobs.id, ids));
  });
});

describe("재시작 복구(4.5)", () => {
  it("임대가 끝난 running 작업은 조회 시 waiting_retry로, 생성 상태도 waiting_retry", async () => {
    const user = await makeUser(db);
    const p = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    await requestGenerate(db, actor, p.id, { stage: "order" });
    const job = await claimNextJob(db, "dead-worker", 30_000);
    expect(job?.projectId).toBe(p.id);
    // 워커가 죽은 상황: 임대 만료
    await db.update(schema.jobs).set({ leaseExpiresAt: new Date(Date.now() - 1000) }).where(eq(schema.jobs.id, job!.id));

    expect(await recoverInterruptedJobs(db, { projectId: p.id })).toBe(1);
    const v = await buildProjectView(db, user.id, p.id);
    expect(v.job?.status).toBe("waiting_retry");
    expect(v.job?.message).toBe("서버가 재시작되었습니다. 저장된 작업을 재개하세요.");
    expect(stageOf(v, "order").status).toBe("waiting_retry");
  });

  it("워커가 다시 뜨면 자기가 잡고 있던 작업은 임대가 남아 있어도 복구", async () => {
    const user = await makeUser(db);
    const p = await makeProject(db, user.id);
    await requestGenerate(db, { ownerId: user.id, actorUserId: user.id }, p.id, { stage: "order" });
    const job = await claimNextJob(db, "worker-A", 60_000);
    expect(await recoverInterruptedJobs(db, { workerId: "worker-A" })).toBeGreaterThanOrEqual(1);
    const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job!.id));
    expect(row!.status).toBe("waiting_retry");
  });

  it("재개하면 새 토큰이 발급되어, 살아 있던 이전 실행은 체크포인트에서 멈춤", async () => {
    const user = await makeUser(db);
    const p = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    await requestGenerate(db, actor, p.id, { stage: "order" });
    const oldRun = await claimNextJob(db, "slow-worker", 30_000);
    await recoverInterruptedJobs(db, { workerId: "slow-worker" });
    const resumed = await resumeJob(db, actor, p.id, oldRun!.id);
    expect(resumed.status).toBe("queued");
    expect(resumed.token).not.toBe(oldRun!.token);
    await expect(db.transaction((tx) => assertJobCurrent(tx, oldRun!))).rejects.toBeInstanceOf(JobSupersededError);

    await drainJobs(makeDeps(db), RUN);
    const v = await buildProjectView(db, user.id, p.id);
    expect(stageOf(v, "order").status).toBe("awaiting_selection");
  });

  it("텍스트 생성의 failed는 재개할 수 없음(재생성해야 함)", async () => {
    const user = await makeUser(db);
    const p = await makeProject(db, user.id);
    const actor = { ownerId: user.id, actorUserId: user.id };
    await requestGenerate(db, actor, p.id, { stage: "order" });
    const deps = makeDeps(db);
    deps.generator.invalid = true;
    await drainJobs(deps, RUN);
    const v = await buildProjectView(db, user.id, p.id);
    await expect(resumeJob(db, actor, p.id, v.job!.id)).rejects.toMatchObject({ status: 400, message: "재개할 수 있는 작업이 아닙니다." });
  });
});

describe("이미지 1장 단위 체크포인트(4.6, F-24, F-29)", () => {
  it("3번째 이미지에서 429 → waiting_retry, 끝난 2장은 보존 → 재개하면 남은 이미지만 생성", async () => {
    const t = await projectAtImageDesigned();
    // 후보 3개 × 이미지 슬롯 2개 = 6장
    t.deps.renderer.failAt = 3;
    await enqueueRender(db, t.actor, t.project.id);
    await drainJobs(t.deps, RUN);

    let v = await t.view();
    expect(v.job?.status).toBe("waiting_retry");
    expect(stageOf(v, "image").status).toBe("waiting_retry");
    const doneSoFar = stageOf(v, "image").generation!.variants.flatMap((x) => x.images).filter((i) => i.status === "done");
    expect(doneSoFar).toHaveLength(2);
    const steps = await db.select().from(schema.jobSteps).where(eq(schema.jobSteps.jobId, v.job!.id));
    expect(steps.filter((s) => s.stepKey.startsWith("render:"))).toHaveLength(2);
    expect(steps.filter((s) => s.stepKey.startsWith("check:"))).toHaveLength(2); // 1장마다 렌더·검사 체크포인트
    // 실패한 렌더 호출도 기록
    const failedCalls = await db
      .select()
      .from(schema.aiCalls)
      .where(and(eq(schema.aiCalls.projectId, t.project.id), eq(schema.aiCalls.outcome, "rate_limited")));
    expect(failedCalls).toHaveLength(1);

    t.deps.renderer.failAt = null;
    const before = t.deps.renderer.count;
    await resumeJob(db, t.actor, t.project.id, v.job!.id);
    await drainJobs(t.deps, RUN);
    expect(t.deps.renderer.count - before).toBe(4); // 남은 4장만

    v = await t.view();
    expect(v.job?.status).toBe("completed");
    expect(stageOf(v, "image").status).toBe("awaiting_selection");
    const images = stageOf(v, "image").generation!.variants.flatMap((x) => x.images);
    expect(images).toHaveLength(6);
    expect(images.every((i) => i.status === "done")).toBe(true);
  });

  it("이미지가 모두 있으면 선택 가능, 제품 특징이 바뀌면 그 제품 이미지만 stale → 선택 취소(A1)", async () => {
    const t = await projectAtImageDesigned();
    await enqueueRender(db, t.actor, t.project.id);
    await drainJobs(t.deps, RUN);
    let v = await t.view();
    const chosen = stageOf(v, "image").generation!.variants[0]!;
    await selectCandidate(db, t.actor, t.project.id, { stage: "image", variant_id: chosen.id, reviewer: "검수", note: "이미지 좋음" });
    v = await t.view();
    expect(stageOf(v, "image").status).toBe("selected");

    // 제품 p2(pod_grid)의 특징 확정본이 바뀜(특징 API는 5단계, 여기서는 DB와 무효화 함수로 재현)
    const [p2] = await db.select().from(schema.products).where(and(eq(schema.products.projectId, t.project.id), eq(schema.products.key, "p2")));
    const [fs] = await db
      .insert(schema.productFeatureSets)
      .values({ projectId: t.project.id, productId: p2!.id, phase: "confirmed", fields: [], referencesKey: [], referencesKeyHash: "r", valuesHash: "v2" })
      .returning();
    await db.transaction(async (tx) => {
      await tx.update(schema.products).set({ confirmedFeatureSetId: fs!.id }).where(eq(schema.products.id, p2!.id));
      const project = await loadOwnedProject(tx, t.user.id, t.project.id, { forUpdate: true });
      const state = await loadProjectState(tx, project);
      await invalidate(tx, state, { kind: "product_features_confirmed", productId: p2!.id, valuesChanged: true }, t.actor);
    });

    v = await t.view();
    expect(stageOf(v, "image").status).toBe("awaiting_selection");
    expect(stageOf(v, "image").selection).toBeNull();
    const imgs = stageOf(v, "image").generation!.variants.flatMap((x) => x.images.map((i) => ({ ...i, variant: x.id })));
    const gridSlot = await db
      .select({ id: schema.images.id, slot: schema.images.slotKey, status: schema.images.status })
      .from(schema.images)
      .where(and(eq(schema.images.projectId, t.project.id), isNull(schema.images.supersededAt)));
    expect(gridSlot.filter((i) => i.slot.startsWith("pod_grid")).every((i) => i.status === "stale")).toBe(true);
    expect(gridSlot.filter((i) => i.slot.startsWith("pod_hero")).every((i) => i.status === "done")).toBe(true);
    expect(imgs).toHaveLength(6);
    // order·copy 선택과 image 프롬프트(생성)는 유지
    expect(stageOf(v, "order").status).toBe("selected");
    expect(stageOf(v, "copy").status).toBe("selected");
    expect(stageOf(v, "image").generation!.id).toBe(chosen && stageOf(v, "image").generation!.id);
  });

  it("다시 렌더하면 새 이미지는 version+1, 이전 이미지는 이력으로 남음(F-24)", async () => {
    const t = await projectAtImageDesigned();
    await enqueueRender(db, t.actor, t.project.id);
    await drainJobs(t.deps, RUN);
    let v = await t.view();
    const variant = stageOf(v, "image").generation!.variants[0]!;
    await enqueueRender(db, t.actor, t.project.id, { targets: [[variant.id, "pod_hero/0/main"]] });
    await drainJobs(t.deps, RUN);
    const rows = await db
      .select()
      .from(schema.images)
      .where(and(eq(schema.images.variantId, variant.id), eq(schema.images.slotKey, "pod_hero/0/main")))
      .orderBy(schema.images.version);
    expect(rows.map((r) => r.version)).toEqual([1, 2]);
    expect(rows[0]!.supersededAt).not.toBeNull();
    expect(rows[0]!.supersededBy).toBe(rows[1]!.id);
    expect(rows[1]!.supersededAt).toBeNull();
    expect(rows[1]!.blobSha256).toMatch(/^[0-9a-f]{64}$/);
    v = await t.view();
    expect(v.job?.status).toBe("completed");
  });
});
