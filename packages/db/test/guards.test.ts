import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { schema, pgCode } from "@crm/db";
import { ownerDb, testDb } from "../../../test/db.js";
import { makeProject, makeUser } from "../../app/test/fixtures.js";

const app = testDb();
const owner = ownerDb();
afterAll(async () => {
  await app.close();
  await owner.close();
});

let userId = "";
let projectId = "";
beforeAll(async () => {
  const u = await makeUser(app.db);
  userId = u.id;
  projectId = (await makeProject(app.db, u.id)).id;
});

async function expectFails(p: Promise<unknown>, code?: string) {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  expect(err, "실패해야 합니다").not.toBeNull();
  if (code) expect(pgCode(err)).toBe(code);
}

describe("감사 로그: 추가만 가능(7장)", () => {
  it("앱 역할은 UPDATE·DELETE 권한 자체가 없음(42501)", async () => {
    await expectFails(app.db.update(schema.auditEvents).set({ event: "x" }).where(eq(schema.auditEvents.projectId, projectId)), "42501");
    await expectFails(app.db.delete(schema.auditEvents).where(eq(schema.auditEvents.projectId, projectId)), "42501");
  });
  it("테이블 소유 역할이어도 트리거가 UPDATE·DELETE·TRUNCATE를 막음(P0001)", async () => {
    await expectFails(owner.db.update(schema.auditEvents).set({ event: "x" }).where(eq(schema.auditEvents.projectId, projectId)), "P0001");
    await expectFails(owner.db.delete(schema.auditEvents).where(eq(schema.auditEvents.projectId, projectId)), "P0001");
    await expectFails(owner.db.execute(sql`truncate audit_events cascade`), "P0001");
  });
  it("시각 필드는 at(UTC timestamptz)", async () => {
    const [row] = await app.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.projectId, projectId)).limit(1);
    expect(row!.event).toBe("project_created");
    expect(row!.at).toBeInstanceOf(Date);
    const r = await app.db.execute(sql`select data_type from information_schema.columns where table_name='audit_events' and column_name='at'`);
    expect((r.rows[0] as { data_type: string }).data_type).toBe("timestamp with time zone");
  });
  it("AI 호출 기록도 추가만 가능", async () => {
    const [c] = await app.db
      .insert(schema.aiCalls)
      .values({ ownerId: userId, projectId, purpose: "test", provider: "fake", model: "m", promptSha256: "h", outcome: "invalid" })
      .returning();
    await expectFails(owner.db.update(schema.aiCalls).set({ outcome: "ok" }).where(eq(schema.aiCalls.id, c!.id)), "P0001");
  });
});

describe("닫힘 1회와 보관 행 동결", () => {
  it("선택: revoked_at은 한 번만, 다른 열은 못 바꿈, 삭제 불가", async () => {
    const [sel] = await app.db.select().from(schema.selections).where(eq(schema.selections.projectId, projectId));
    // 3 POD 프로젝트에는 자동 선택이 없으므로 직접 만듭니다
    expect(sel).toBeUndefined();
    const one = await makeProject(app.db, userId, {
      brief: { persona: "work" },
      pods: [{ id: "pod_a", label: "a", type: "text", copy_slots: [{ id: "h", role: "headline", source_text: "원문" }] }],
    });
    const [auto] = await app.db.select().from(schema.selections).where(eq(schema.selections.projectId, one.id));
    expect(auto!.auto).toBe(true);
    await expectFails(app.db.update(schema.selections).set({ note: "변조" }).where(eq(schema.selections.id, auto!.id)), "P0001");
    await app.db.update(schema.selections).set({ revokedAt: new Date(), revokedReason: "테스트" }).where(eq(schema.selections.id, auto!.id));
    await expectFails(app.db.update(schema.selections).set({ revokedAt: new Date() }).where(eq(schema.selections.id, auto!.id)), "P0001");
    await expectFails(owner.db.delete(schema.selections).where(eq(schema.selections.id, auto!.id)), "P0001");
  });
  it("생성: 보관(archived_at)된 행은 상태도 바꿀 수 없음", async () => {
    const one = await makeProject(app.db, userId, {
      brief: { persona: "work" },
      pods: [{ id: "pod_a", label: "a", type: "text", copy_slots: [{ id: "h", role: "headline", source_text: "원문" }] }],
    });
    const [gen] = await app.db.select().from(schema.generations).where(eq(schema.generations.projectId, one.id));
    await app.db.update(schema.generations).set({ status: "completed" }).where(eq(schema.generations.id, gen!.id)); // 열린 동안은 허용
    await app.db.update(schema.generations).set({ archivedAt: new Date(), archivedReason: "테스트" }).where(eq(schema.generations.id, gen!.id));
    await expectFails(app.db.update(schema.generations).set({ status: "failed" }).where(eq(schema.generations.id, gen!.id)), "P0001");
  });
  it("앱 역할은 프로젝트를 삭제할 수 없음", async () => {
    await expectFails(app.db.delete(schema.projects).where(eq(schema.projects.id, projectId)), "42501");
  });
});

describe("구조 제약", () => {
  it("단계마다 현재 생성은 1개(부분 유니크)", async () => {
    const base = { projectId, stage: "copy", status: "running", dependsOn: "x", podVersion: 1 };
    await app.db.insert(schema.generations).values({ ...base, round: 90 });
    await expectFails(app.db.insert(schema.generations).values({ ...base, round: 91 }), "23505");
  });
  it("다른 프로젝트의 생성에 후보를 붙일 수 없음(복합 외래 키)", async () => {
    const other = await makeProject(app.db, userId);
    const [gen] = await app.db
      .insert(schema.generations)
      .values({ projectId: other.id, stage: "order", round: 1, status: "running", dependsOn: "x", podVersion: 1 })
      .returning();
    await expectFails(
      app.db.insert(schema.variants).values({ projectId, generationId: gen!.id, position: 0, title: "t", strategy: "s", reason: "r", payload: {}, payloadHash: "h" }),
      "23503",
    );
  });
  it("작업 오류 메시지는 400자 이하", async () => {
    await expectFails(
      app.db.insert(schema.jobs).values({ projectId, ownerId: userId, kind: "generate", inputFingerprint: "x", status: "failed", errorMessage: "가".repeat(401), locksProject: false }),
      "23514",
    );
  });
});
