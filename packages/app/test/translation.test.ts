import { afterAll, describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import {
  AppError,
  acknowledgeWarning,
  aiRefix,
  approvalView,
  approveRender,
  assemblyPreview,
  buildProjectView,
  confirmTranslation,
  drainJobs,
  editAssembly,
  exportZip,
  finalizeProject,
  fixSegment,
  listHistory,
  requestGenerate,
  requestTranslation,
  selectCandidate,
  translationView,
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

const call = (purpose: string): AiCallRecord => ({ purpose, provider: "fake", model: "m", promptSha256: "e".repeat(64), outcome: "ok" });
/** 원문 앞에 [EN]을 붙이는 합성 번역기. bad 집합의 슬롯은 수치를 바꿔 결정적 검사에 걸리게 함 */
class FakeTranslator implements TextModel {
  provider = "fake";
  model = "translator";
  /** 숫자가 든 구간의 수치를 바꿔 결정적 검사에 걸리게 함(수정 지시가 있으면 바르게 번역) */
  badDigits = false;
  requests: TextRequest[] = [];
  async generateJson(req: TextRequest) {
    this.requests.push(req);
    const segs = [...req.user.matchAll(/^\[(s\d+)\] \([^)]*\) (.*)$/gm)].map((m) => ({ id: m[1]!, src: m[2]! }));
    return { data: { segments: segs.map((s) => ({ id: s.id, text: this.badDigits && /\d/.test(s.src) && !req.user.includes("→ 고칠 점") ? s.src.replace(/\d+/g, "99") : `[EN] ${s.src}` })) }, calls: [call(req.purpose)] };
  }
}
class FakeVerifier implements TextModel {
  provider = "fake";
  model = "verifier";
  flag: string | null = null;
  async generateJson(req: TextRequest) {
    const ids = [...req.user.matchAll(/^\[(s\d+)\] 번역: (.*)$/gm)].map((m) => ({ id: m[1]!, text: m[2]! }));
    const target = this.flag ? ids.find((i) => i.text.includes(this.flag!)) : undefined;
    return { data: { issues: target ? [{ segment_id: target.id, type: "awkward", severity: "low", suggestion: "더 자연스럽게" }] : [] }, calls: [call(req.purpose)] };
  }
}

async function ready() {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const translator = new FakeTranslator();
  const verifier = new FakeVerifier();
  const checker: TextModel = {
    provider: "fake",
    model: "c",
    async generateJson(req) {
      const ids = [...req.user.matchAll(/^- (\S+) \(/gm)].map((m) => m[1]!);
      return { data: { checks: ids.map((id) => ({ id, status: "pass", evidence: "ok" })), summary: "ok" }, calls: [call(req.purpose)] };
    },
  };
  const deps = { ...makeDeps(db), checker, translator, verifier };
  const view = () => buildProjectView(db, user.id, project.id);
  for (const [i, pr] of (await view()).products.entries()) await confirmProductForImages(db, deps, actor, project.id, pr.id, i + 70);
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
  await updateSettings(db, actor, project.id, { target_locales: ["en-US"] });
  const tv = () => translationView(db, user.id, project.id).then((x) => x.locales[0]!);
  const run = async () => {
    await requestTranslation(db, actor, project.id, "en-US", {});
    await drainJobs(deps, RUN);
  };
  return { user, project, actor, deps, translator, verifier, tv, run };
}

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );

describe("번역 → 검사 → 검증 → 확인(R-15)", () => {
  it("모든 텍스트(제목·고지 포함)를 번역하고, 문제 없으면 clean, 확인하면 승인 가능", async () => {
    const t = await ready();
    await t.run();
    const v = await t.tv();
    expect(v.segments.map((s) => s.slot_key)).toEqual(expect.arrayContaining(["$subject", "pod_legal/0/legal", "pod_hero/0/headline"]));
    expect(v.segments.every((s) => s.text.startsWith("[EN] ") && s.status === "ok")).toBe(true);
    expect(t.translator.requests[0]!.system).toContain("용어집");
    await confirmTranslation(db, t.deps.blobs, t.actor, t.project.id, "en-US", { reviewer: "번역검수" });
    expect((await t.tv()).confirmed).toBe(true);
    const a = await approvalView(db, t.deps.blobs, t.user.id, t.project.id);
    expect(a.blockers).toEqual([]);
    // 언어별 HTML이 ZIP에 들어가고 lang이 맞음
    await finalizeProject(db, t.deps.blobs, t.actor, t.project.id, { reviewer: "승인", checks: { facts: true, copy: true, images: true, legal: true } });
    const files = unzipSync((await exportZip(db, t.deps.blobs, t.user.id, t.project.id)).zip);
    const en = strFromU8(files["email.en-US.html"]!);
    expect(en).toContain('<html lang="en-US"');
    expect(en).toContain("[EN] ");
    expect(strFromU8(files["email.html"]!)).toContain('<html lang="ko-KR"');
    // 미리보기 언어 선택
    const pv = await assemblyPreview(db, t.user.id, t.project.id, { image: (id) => id, blob: (s) => s }, "en-US");
    expect(pv.subject.startsWith("[EN] ")).toBe(true);
  });

  it("결정적 검사·AI 검증 문제는 issue, 직접 수정하면 다시 검사, 남은 문제는 '확인함' 없이는 언어 확인 불가", async () => {
    const t = await ready();
    t.translator.badDigits = true;
    t.verifier.flag = "[EN] 펼치";
    await t.run();
    let v = await t.tv();
    const issues = v.segments.filter((s) => s.status === "issue");
    expect(issues.length).toBeGreaterThanOrEqual(1);
    expect((await errorOf(confirmTranslation(db, t.deps.blobs, t.actor, t.project.id, "en-US", { reviewer: "a" }))).message).toContain("해결되지 않은 번역 문제");
    // 하나는 직접 고치고
    const first = issues[0]!;
    const res = await fixSegment(db, t.actor, t.project.id, "en-US", { segment_id: first.id, text: `[EN] ${first.source}` });
    expect(res.result.issues).toEqual([]);
    v = await t.tv();
    expect(v.segments.find((s) => s.id === first.id)!.status).toBe("fixed");
    // 남은 문제는 확인함
    const a = await approvalView(db, t.deps.blobs, t.user.id, t.project.id);
    for (const w of a.warnings.filter((x) => x.kind === "translation")) await acknowledgeWarning(db, t.deps.blobs, t.actor, t.project.id, { target_kind: "translation", target_ref: w.target_ref, warning_hash: w.warning_hash, reviewer: "검수" });
    await confirmTranslation(db, t.deps.blobs, t.actor, t.project.id, "en-US", { reviewer: "번역검수" });
    expect((await t.tv()).confirmed).toBe(true);
    expect((await listHistory(db, t.user.id, t.project.id)).some((e) => e.event === "translation_segment_fixed")).toBe(true);
  });

  it("AI 재수정은 지적 사항을 붙여 다시 번역, 3회 상한", async () => {
    const t = await ready();
    t.translator.badDigits = true;
    await t.run();
    const bad = (await t.tv()).segments.find((s) => s.status === "issue")!;
    await aiRefix(db, t.translator, t.verifier, t.actor, t.project.id, "en-US", { segment_ids: [bad.id] });
    expect(t.translator.requests.at(-1)!.user).toContain("→ 고칠 점");
    expect((await t.tv()).segments.find((s) => s.id === bad.id)!.status).toBe("fixed");
    await aiRefix(db, t.translator, t.verifier, t.actor, t.project.id, "en-US", { segment_ids: [bad.id] });
    await aiRefix(db, t.translator, t.verifier, t.actor, t.project.id, "en-US", { segment_ids: [bad.id] });
    expect((await errorOf(aiRefix(db, t.translator, t.verifier, t.actor, t.project.id, "en-US", { segment_ids: [bad.id] }))).message).toContain("3회");
  });

  it("조립 텍스트를 고치면 그 구간은 stale, 언어 확인 취소, 다시 번역해야 함", async () => {
    const t = await ready();
    await t.run();
    await confirmTranslation(db, t.deps.blobs, t.actor, t.project.id, "en-US", { reviewer: "번역검수" });
    await editAssembly(db, t.deps.blobs, t.actor, t.project.id, { ops: [{ op: "copy", slot_key: "pod_hero/0/headline", text: "펼치면 더 큰" }] });
    const v = await t.tv();
    expect(v.stale).toBe(true);
    expect(v.confirmed).toBe(false);
    expect(v.segments.find((s) => s.slot_key === "pod_hero/0/headline")!.status).toBe("stale");
    expect((await errorOf(confirmTranslation(db, t.deps.blobs, t.actor, t.project.id, "en-US", { reviewer: "a" }))).message).toContain("다시 번역");
    expect((await approvalView(db, t.deps.blobs, t.user.id, t.project.id)).blockers).toContain("en-US: 사람 확인이 필요합니다.");
  });
});
