import { afterAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import { ACK_REF, type Change } from "@crm/domain";
import { buildProjectView, drainJobs, invalidate, listHistory, loadOwnedProject, loadProjectState, requestGenerate, selectCandidate } from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, makeDeps, makeProject, makeUser, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

/**
 * order·copy 선택 + 조립·번역(확인 포함)·경고 확인·가독성·최종 승인까지 채운 프로젝트.
 * 조립 이후 테이블의 API는 7~10단계에서 만들므로, 여기서는 행을 직접 넣어 무효화 적용만 검증합니다.
 */
async function fullProject() {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const deps = makeDeps(db);
  for (const stage of ["order", "copy"] as const) {
    await requestGenerate(db, actor, project.id, { stage });
    await drainJobs(deps, RUN);
    const v = await buildProjectView(db, user.id, project.id);
    await selectCandidate(db, actor, project.id, { stage, variant_id: stageOf(v, stage).generation!.variants[0]!.id, reviewer: "검수", note: "선택" });
  }
  const pid = project.id;
  const sels = await db.select().from(schema.selections).where(and(eq(schema.selections.projectId, pid), isNull(schema.selections.revokedAt)));
  const [asm] = await db.insert(schema.assemblies).values({ projectId: pid, selectionIds: sels.map((s) => s.id) }).returning();
  await db.insert(schema.assemblyPods).values({ assemblyId: asm!.id, projectId: pid, podId: "pod_hero", position: 0, layout: "overlay" });
  await db.insert(schema.assemblySlots).values({ assemblyId: asm!.id, projectId: pid, slotKey: "pod_hero/0/headline", kind: "copy", text: "수정본", originalText: "원본" });
  const [tr] = await db.insert(schema.translations).values({ projectId: pid, assemblyId: asm!.id, locale: "en-US", status: "clean" }).returning();
  const [conf] = await db.insert(schema.translationConfirmations).values({ projectId: pid, translationId: tr!.id, locale: "en-US", contentHash: "c", reviewerName: "검수" }).returning();
  const [read] = await db
    .insert(schema.readabilityChecks)
    .values({ projectId: pid, assemblyId: asm!.id, podId: "pod_hero", locale: "ko-KR", kind: "computed", inputHash: "i", warnings: [{ type: "contrast" }] })
    .returning();
  const [ack] = await db
    .insert(schema.acknowledgements)
    .values({ projectId: pid, targetKind: "readability", targetRef: ACK_REF.readability("pod_hero", "ko-KR"), warningHash: "w", reviewerName: "검수" })
    .returning();
  const [final] = await db
    .insert(schema.finalApprovals)
    .values({ projectId: pid, reviewerName: "승인자", checks: {}, acknowledgementIds: [ack!.id], selectionIds: sels.map((s) => s.id), imageHashes: {}, contentHashes: { "ko-KR": "x" } })
    .returning();
  const apply = (change: Change) =>
    db.transaction(async (tx) => {
      const p = await loadOwnedProject(tx, user.id, pid, { forUpdate: true });
      return invalidate(tx, await loadProjectState(tx, p), change, actor);
    });
  return { user, pid, asm: asm!, tr: tr!, conf: conf!, read: read!, ack: ack!, final: final!, apply };
}

const one = async <T>(q: Promise<T[]>) => (await q)[0]!;

describe("무효화 적용(DB)", () => {
  it("브리프·POD 저장: 생성 보관, 선택 취소, 조립 초기화, 번역 보관(확인 취소), final 취소 + final_invalidated 이벤트", async () => {
    const f = await fullProject();
    const ops = await f.apply({ kind: "brief_or_pods_saved" });
    expect(ops.map((o) => o.op)).toContain("invalidateFinal");

    const gens = await db.select().from(schema.generations).where(eq(schema.generations.projectId, f.pid));
    expect(gens.every((g) => g.archivedAt)).toBe(true);
    const sels = await db.select().from(schema.selections).where(eq(schema.selections.projectId, f.pid));
    expect(sels.every((s) => s.revokedAt && s.revokedReason === "브리프 또는 POD 구조가 변경되었습니다.")).toBe(true);
    expect((await one(db.select().from(schema.assemblies).where(eq(schema.assemblies.id, f.asm.id)))).resetAt).not.toBeNull();
    expect((await one(db.select().from(schema.translations).where(eq(schema.translations.id, f.tr.id)))).archivedAt).not.toBeNull();
    expect((await one(db.select().from(schema.translationConfirmations).where(eq(schema.translationConfirmations.id, f.conf.id)))).revokedAt).not.toBeNull();
    const final = await one(db.select().from(schema.finalApprovals).where(eq(schema.finalApprovals.id, f.final.id)));
    expect(final.invalidatedReason).toBe("브리프 또는 POD 구조가 변경되었습니다.");
    const history = await listHistory(db, f.user.id, f.pid);
    expect(history.find((e) => e.event === "final_invalidated")?.payload).toMatchObject({ final_approval_id: f.final.id });
    // 유지: 제품(특징·레퍼런스)
    expect(await db.select().from(schema.products).where(eq(schema.products.projectId, f.pid))).toHaveLength(2);

    // 다시 적용해도 닫힘 1회 규칙을 어기지 않음(대상이 없으므로 Op 없음)
    expect(await f.apply({ kind: "brief_or_pods_saved" })).toEqual([]);
  });

  it("조립 카피 수정: 번역 확인·가독성·확인 기록·final만 초기화, 조립과 선택은 유지", async () => {
    const f = await fullProject();
    await f.apply({ kind: "assembly_edited", copySlotKeys: ["pod_hero/0/headline"], podIds: ["pod_hero"] });
    expect((await one(db.select().from(schema.translationConfirmations).where(eq(schema.translationConfirmations.id, f.conf.id)))).revokedAt).not.toBeNull();
    expect((await one(db.select().from(schema.readabilityChecks).where(eq(schema.readabilityChecks.id, f.read.id)))).supersededAt).not.toBeNull();
    expect((await one(db.select().from(schema.acknowledgements).where(eq(schema.acknowledgements.id, f.ack.id)))).revokedAt).not.toBeNull();
    expect((await one(db.select().from(schema.finalApprovals).where(eq(schema.finalApprovals.id, f.final.id)))).invalidatedAt).not.toBeNull();
    expect((await one(db.select().from(schema.assemblies).where(eq(schema.assemblies.id, f.asm.id)))).resetAt).toBeNull();
    expect((await one(db.select().from(schema.translations).where(eq(schema.translations.id, f.tr.id)))).archivedAt).toBeNull();
    const open = await db.select().from(schema.selections).where(and(eq(schema.selections.projectId, f.pid), isNull(schema.selections.revokedAt)));
    expect(open).toHaveLength(2);
  });

  it("언어 설정 변경: 빠진 언어만 번역 보관, 생성·조립 유지", async () => {
    const f = await fullProject();
    await f.apply({ kind: "locales_changed", removed: ["en-US"] });
    expect((await one(db.select().from(schema.translations).where(eq(schema.translations.id, f.tr.id)))).archivedAt).not.toBeNull();
    expect((await one(db.select().from(schema.assemblies).where(eq(schema.assemblies.id, f.asm.id)))).resetAt).toBeNull();
    const gens = await db.select().from(schema.generations).where(and(eq(schema.generations.projectId, f.pid), isNull(schema.generations.archivedAt)));
    expect(gens).toHaveLength(2);
  });

  it("경고 확인·채점 기준 변경: 아무것도 바뀌지 않음", async () => {
    const f = await fullProject();
    expect(await f.apply({ kind: "acknowledged" })).toEqual([]);
    expect(await f.apply({ kind: "rubric_changed" })).toEqual([]);
    expect((await one(db.select().from(schema.finalApprovals).where(eq(schema.finalApprovals.id, f.final.id)))).invalidatedAt).toBeNull();
  });
});
