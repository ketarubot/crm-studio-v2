import { afterAll, describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { sha256Hex } from "@crm/domain";
import {
  AppError,
  acknowledgeWarning,
  approvalView,
  approveRender,
  buildManifest,
  buildProjectView,
  drainJobs,
  editAssembly,
  exportZip,
  finalizeProject,
  listHistory,
  listProjects,
  requestGenerate,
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

const passChecker: TextModel = {
  provider: "fake",
  model: "checker",
  async generateJson(req: TextRequest) {
    const ids = [...req.user.matchAll(/^- (\S+) \(/gm)].map((m) => m[1]!);
    const call: AiCallRecord = { purpose: req.purpose, provider: "fake", model: "checker", promptSha256: "d".repeat(64), outcome: "ok" };
    return { data: { checks: ids.map((id) => ({ id, status: "pass", evidence: "일치" })), summary: "문제 없음" }, calls: [call] };
  },
};

async function ready(checker: TextModel | null = passChecker) {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const deps = { ...makeDeps(db), checker };
  const view = () => buildProjectView(db, user.id, project.id);
  for (const [i, pr] of (await view()).products.entries()) await confirmProductForImages(db, deps, actor, project.id, pr.id, i + 50);
  for (const stage of ["order", "copy", "image"] as const) {
    await requestGenerate(db, actor, project.id, { stage });
    await drainJobs(deps, RUN);
    if (stage === "image") {
      await approveRender(db, actor, project.id, { reviewer: "검수" });
      await drainJobs(deps, RUN);
    }
    const v = await view();
    await selectCandidate(db, actor, project.id, { stage, variant_id: stageOf(v, stage).generation!.variants[0]!.id, reviewer: "검수", note: "선택" });
  }
  const approval = () => approvalView(db, deps.blobs, user.id, project.id);
  const finalize = () => finalizeProject(db, deps.blobs, actor, project.id, { reviewer: "최종승인자", checks: { facts: true, copy: true, images: true, legal: true } });
  return { user, project, actor, deps, view, approval, finalize };
}

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );

describe("경고 확인(R-14)", () => {
  it("검사 error 이미지는 '확인함'이 필요하고, 해시가 다르면 거부, 확인하면 막는 항목에서 빠짐", async () => {
    const t = await ready(null); // 검사기 없음 → error
    let a = await t.approval();
    const imgWarnings = a.warnings.filter((w) => w.kind === "product_check");
    expect(imgWarnings).toHaveLength(2);
    expect(a.can_finalize).toBe(false);
    expect(a.blockers.join()).toContain("경고를 확인해야 합니다");
    const w = imgWarnings[0]!;
    const bad = await errorOf(acknowledgeWarning(db, t.deps.blobs, t.actor, t.project.id, { target_kind: w.kind, target_ref: w.target_ref, warning_hash: "0".repeat(64), reviewer: "검수" }));
    expect(bad.status).toBe(409);
    for (const x of imgWarnings) await acknowledgeWarning(db, t.deps.blobs, t.actor, t.project.id, { target_kind: x.kind, target_ref: x.target_ref, warning_hash: x.warning_hash, reviewer: "검수", note: "육안 확인" });
    a = await t.approval();
    expect(a.warnings.every((x) => x.acknowledged)).toBe(true);
    expect(a.can_finalize).toBe(true);
    expect((await listHistory(db, t.user.id, t.project.id))[0]!.event).toBe("acknowledged");
  });

  it("카피 정책 위반은 확인으로 넘길 수 없고 승인을 막음", async () => {
    const t = await ready();
    await editAssembly(db, t.deps.blobs, t.actor, t.project.id, { ops: [{ op: "copy", slot_key: "pod_hero/0/body", text: "최대 50% 할인" }] });
    const a = await t.approval();
    expect(a.blockers.join()).toContain("카피 정책 위반");
    expect((await errorOf(t.finalize())).message).toContain("남은 항목");
  });

  it("대상 언어가 있는데 번역이 없으면 승인 불가", async () => {
    const t = await ready();
    await updateSettings(db, t.actor, t.project.id, { target_locales: ["en-US"] });
    expect((await t.approval()).blockers).toContain("en-US: 번역이 없습니다.");
  });
});

describe("최종 승인 1회와 내보내기(F-34, F-35)", () => {
  it("체크리스트 4개 필수 → 승인(언어별 HTML 해시 저장) → ZIP(email.html·images·manifest·README) 해시 일치", async () => {
    const t = await ready();
    expect((await errorOf(finalizeProject(db, t.deps.blobs, t.actor, t.project.id, { reviewer: "a", checks: { facts: true, copy: true, images: false, legal: true } }))).message).toContain("체크리스트");
    await t.finalize();
    const a = await t.approval();
    expect(a.final?.reviewer).toBe("최종승인자");
    const hashes = a.final!.content_hashes as Record<string, string>;
    expect(Object.keys(hashes)).toEqual(["ko-KR"]);
    const { zip } = await exportZip(db, t.deps.blobs, t.user.id, t.project.id);
    const files = unzipSync(zip);
    const names = Object.keys(files).sort();
    expect(names).toContain("email.html");
    expect(names).toContain("manifest.json");
    expect(names).toContain("README.txt");
    expect(names.filter((n) => n.startsWith("images/")).length).toBeGreaterThan(0);
    const html = strFromU8(files["email.html"]!);
    expect(sha256Hex(html)).toBe(hashes["ko-KR"]);
    expect(html).toMatch(/images\/[0-9a-f]{64}\.(png|jpg)/);
    expect(html).not.toContain("/api/");
    expect(strFromU8(files["README.txt"]!)).toContain("수신 거부");
    expect((await listHistory(db, t.user.id, t.project.id)).some((e) => e.event === "finalize")).toBe(true);
  });

  it("단계 요약(post_stages)과 목록 상태: 조립 편집 중 → 승인 완료 → 조립을 고치면 다시 편집 중", async () => {
    const t = await ready();
    const listed = async () => (await listProjects(db, t.user.id)).find((x) => x.id === t.project.id)!;
    expect((await t.view()).post_stages).toMatchObject({ assembly: { exists: true, policy_issues: 0 }, translations: [], final: { approved: false } });
    expect(await listed()).toMatchObject({ stage: "assembly", status: "editing" });
    await t.finalize();
    expect((await t.view()).post_stages.final.approved).toBe(true);
    expect(await listed()).toMatchObject({ stage: "final", status: "approved" });
    await editAssembly(db, t.deps.blobs, t.actor, t.project.id, { ops: [{ op: "layout", pod_id: "pod_legal", layout: "image_top" }] });
    expect((await t.view()).post_stages.final.approved).toBe(false);
    expect(await listed()).toMatchObject({ stage: "assembly", status: "editing" });
  });

  it("최종 승인 경고의 슬롯 이름에 내부 키($subject)를 보이지 않음", async () => {
    const t = await ready();
    const a = await t.approval();
    for (const text of [...a.warnings.map((w) => w.label), ...a.blockers]) expect(text).not.toContain("$");
  });

  it("승인 뒤 조립을 고치면 승인이 취소되고(사유 기록) ZIP은 거부", async () => {
    const t = await ready();
    await t.finalize();
    await editAssembly(db, t.deps.blobs, t.actor, t.project.id, { ops: [{ op: "layout", pod_id: "pod_legal", layout: "image_top" }] });
    const a = await t.approval();
    expect(a.final).toBeNull();
    expect(a.last_invalidated?.reason).toBe("조립 내용이 변경되었습니다.");
    expect((await errorOf(exportZip(db, t.deps.blobs, t.user.id, t.project.id))).message).toBe("최종 승인 후에 내보낼 수 있습니다.");
    expect((await listHistory(db, t.user.id, t.project.id)).find((e) => e.event === "final_invalidated")!.payload).toMatchObject({ reason: "조립 내용이 변경되었습니다." });
  });

  it("승인 이후 이미지 파일이 바뀌면 내보낼 때 '승인 이후 내용이 변경되었습니다'", async () => {
    const t = await ready();
    await t.finalize();
    const slots = await db.select().from(schema.assemblySlots).where(eq(schema.assemblySlots.projectId, t.project.id));
    const imageId = slots.find((s) => s.kind === "image" && s.imageId)!.imageId!;
    const [img] = await db.select().from(schema.images).where(eq(schema.images.id, imageId));
    const [blob] = await db.select().from(schema.blobs).where(eq(schema.blobs.sha256, img!.blobSha256!));
    const root = (t.deps.blobs as unknown as { root: string }).root;
    await writeFile(join(root, blob!.storageKey), Buffer.from("tampered"));
    expect((await errorOf(exportZip(db, t.deps.blobs, t.user.id, t.project.id))).message).toBe("승인 이후 내용이 변경되었습니다.");
  });

  it("manifest는 승인 없이도 받을 수 있음", async () => {
    const t = await ready();
    const m = await buildManifest(db, t.deps.blobs, t.user.id, t.project.id);
    expect(m.project.id).toBe(t.project.id);
    expect(m.assembly?.pods.length).toBe(3);
    expect(m.history.length).toBeGreaterThan(0);
  });
});
