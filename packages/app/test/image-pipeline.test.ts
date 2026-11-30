import { afterAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  AppError,
  approveRender,
  buildProjectView,
  drainJobs,
  editImagePrompt,
  imageDetails,
  listHistory,
  readImageFile,
  recheckImage,
  regenerateImage,
  requestGenerate,
  resumeJob,
  selectCandidate,
  updatePodReferences,
  type AiCallRecord,
  type TextModel,
  type TextRequest,
} from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, confirmProductForImages, makeDeps, makeProject, makeUser, samplePhoto, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

/** 합성 비전 검사기: verdict(slotKey, n)으로 항목 상태를 정함 */
class ScriptedChecker implements TextModel {
  provider = "fake";
  model = "checker-1";
  requests: TextRequest[] = [];
  constructor(private readonly verdict: (req: TextRequest, n: number) => "pass" | "fail" | "rate_limited" = () => "pass") {}
  async generateJson(req: TextRequest) {
    this.requests.push(req);
    const v = this.verdict(req, this.requests.length);
    const call: AiCallRecord = { purpose: req.purpose, provider: "fake", model: this.model, promptSha256: "c".repeat(64), outcome: v === "rate_limited" ? "rate_limited" : "ok" };
    if (v === "rate_limited") {
      const { ProviderError } = await import("../src/index.js");
      throw new ProviderError("rate_limited", "한도", [call]);
    }
    const ids = [...req.user.matchAll(/^- (\S+) \(/gm)].map((m) => m[1]!);
    return { data: { checks: ids.map((id) => ({ id, status: v, evidence: v === "fail" ? `${id} 모순` : "일치" })), summary: v }, calls: [call] };
  }
}

async function designed(checker: ScriptedChecker | null = new ScriptedChecker()) {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const deps = { ...makeDeps(db), checker };
  const view = () => buildProjectView(db, user.id, project.id);
  for (const [i, pr] of (await view()).products.entries()) await confirmProductForImages(db, deps, actor, project.id, pr.id, i + 10);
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

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );

describe("프롬프트 검수 게이트(F-23)", () => {
  it("편집은 designed에서만, 정책 재검사·장면 템플릿 검증, 이전 값은 history", async () => {
    const t = await designed();
    const v = await t.view();
    const variant = stageOf(v, "image").generation!.variants[0]!;
    const bad = await errorOf(editImagePrompt(db, t.actor, t.project.id, { variant_id: variant.id, slot_key: "pod_hero/0/main", prompt: "폰 뒷면에 logo 크게", template: "main_view" }));
    expect(bad.message).toContain("프롬프트 정책 위반");
    const tpl = await errorOf(editImagePrompt(db, t.actor, t.project.id, { variant_id: variant.id, slot_key: "pod_hero/0/main", prompt: "밝은 거실", template: "product_view" }));
    expect(tpl.message).toContain("main_view");
    await editImagePrompt(db, t.actor, t.project.id, { variant_id: variant.id, slot_key: "pod_hero/0/main", prompt: "창가에서 펼친 폴더블폰, 로고 없이", template: "main_touch" });
    const ev = (await listHistory(db, t.user.id, t.project.id))[0]!;
    expect(ev.event).toBe("image_prompt_edited");
    expect(ev.payload).toMatchObject({ slot_key: "pod_hero/0/main", after: { prompt: "창가에서 펼친 폴더블폰, 로고 없이" } });
  });

  it("승인: 검수자 필수 → 렌더(레퍼런스·확정 특징 포함) → 검사 → 선택 가능, 승인 뒤에는 프롬프트 편집 불가", async () => {
    const t = await designed();
    expect((await errorOf(approveRender(db, t.actor, t.project.id, { reviewer: "" }))).message).toContain("검수자");
    await updatePodReferences(db, t.deps.blobs, t.actor, t.project.id, { action: "add", pod_id: "pod_grid", name: "mood.png", data_base64: await samplePhoto(77) });
    // 연출 레퍼런스 변경으로 image 단계가 보관됐으므로 다시 생성
    await requestGenerate(db, t.actor, t.project.id, { stage: "image" });
    await drainJobs(t.deps, RUN);
    await approveRender(db, t.actor, t.project.id, { reviewer: "김검수" });
    expect((await listHistory(db, t.user.id, t.project.id))[0]).toMatchObject({ event: "image_prompts_approved", payload: { images: 6, checks: 6, reviewer: "김검수" } });
    await drainJobs(t.deps, RUN);
    const v = await t.view();
    expect(stageOf(v, "image").status).toBe("awaiting_selection");
    const grid = t.deps.renderer.inputs.find((x) => x.prompt.includes("버즈"))!;
    expect(grid.references).toBe(2); // 제품 형태 1 + 연출 1
    expect(grid.prompt).toContain("확정 외형 특징");
    const details = await imageDetails(db, t.user.id, t.project.id);
    expect(details.images).toHaveLength(6);
    expect(details.images.every((i) => i.review?.status === "pass" && i.review.rules_version === "img-check-v1")).toBe(true);
    const variant = stageOf(v, "image").generation!.variants[0]!;
    expect((await errorOf(editImagePrompt(db, t.actor, t.project.id, { variant_id: variant.id, slot_key: "pod_hero/0/main", prompt: "x", template: "main_view" }))).message).toContain("검수 단계");
    await selectCandidate(db, t.actor, t.project.id, { stage: "image", variant_id: variant.id, reviewer: "검수", note: "좋음" });
    expect(stageOf(await t.view(), "image").status).toBe("selected");
  });

  it("제품 특징 게이트를 통과하지 못하면 렌더 승인 거부", async () => {
    const t = await designed();
    const v = await t.view();
    const buds = v.products.find((p) => p.key === "p2")!;
    await h.db.update(schema.products).set({ confirmedFeatureSetId: null }).where(eq(schema.products.id, buds.id));
    expect((await errorOf(approveRender(db, t.actor, t.project.id, { reviewer: "a" }))).message).toContain("특징을 확정해야");
  });
});

describe("AI 검사·자동 재생성(F-26, F-27)", () => {
  it("fail이면 사유를 붙여 1번만 자동 재생성, 두 번째도 fail이면 그대로", async () => {
    const t = await designed(new ScriptedChecker((req) => (req.user.includes("버즈") ? "fail" : "pass")));
    await approveRender(db, t.actor, t.project.id, { reviewer: "검수" });
    await drainJobs(t.deps, RUN);
    const d = await imageDetails(db, t.user.id, t.project.id);
    const grids = d.images.filter((i) => i.slot_key.startsWith("pod_grid"));
    expect(grids.every((i) => i.version === 2 && i.auto_regenerations === 1 && i.review?.status === "fail")).toBe(true);
    expect(grids[0]!.regeneration_reason).toContain("모순");
    expect(grids[0]!.history).toHaveLength(1);
    expect(d.images.filter((i) => i.slot_key.startsWith("pod_hero")).every((i) => i.version === 1)).toBe(true);
    expect(t.deps.renderer.count).toBe(9); // 6장 + 버즈 3장 자동 재생성
  });

  it("검사기가 없으면 error로 남김(최종 승인 전 확인 대상), 렌더는 성공", async () => {
    const t = await designed(null);
    await approveRender(db, t.actor, t.project.id, { reviewer: "검수" });
    await drainJobs(t.deps, RUN);
    const d = await imageDetails(db, t.user.id, t.project.id);
    expect(d.images.every((i) => i.review?.status === "error")).toBe(true);
    expect(d.images[0]!.review!.summary).toContain("설정되지 않아");
  });

  it("검사 429는 error를 체크포인트로 남기고 waiting_retry → 재개하면 렌더 없이 필요한 검사만", async () => {
    let limit = true;
    const checker = new ScriptedChecker((_req, n) => (n === 2 && limit ? ((limit = false), "rate_limited") : "pass"));
    const t = await designed(checker);
    await approveRender(db, t.actor, t.project.id, { reviewer: "검수" });
    await drainJobs(t.deps, RUN);
    let v = await t.view();
    expect(v.job?.status).toBe("waiting_retry");
    const renders = t.deps.renderer.count;
    await resumeJob(db, t.actor, t.project.id, v.job!.id);
    await drainJobs(t.deps, RUN);
    v = await t.view();
    expect(v.job?.status).toBe("completed");
    expect(t.deps.renderer.count - renders).toBe(4); // 끝난 2장은 다시 만들지 않음
    const d = await imageDetails(db, t.user.id, t.project.id);
    expect(d.images.every((i) => i.review?.status === "pass")).toBe(true);
    expect(checker.requests.length).toBe(7); // 6장 + error였던 1장 재검사
  });
});

describe("재검사·개별 재생성(F-28)", () => {
  async function rendered() {
    const t = await designed();
    await approveRender(db, t.actor, t.project.id, { reviewer: "검수" });
    await drainJobs(t.deps, RUN);
    const v = await t.view();
    const variant = stageOf(v, "image").generation!.variants[0]!;
    await selectCandidate(db, t.actor, t.project.id, { stage: "image", variant_id: variant.id, reviewer: "검수", note: "좋음" });
    const d = await imageDetails(db, t.user.id, t.project.id);
    return { ...t, variant, img: d.images.find((i) => i.variant_id === variant.id && i.slot_key === "pod_hero/0/main")! };
  }

  it("재검사: 이전 결과는 보관(history에 남김), 선택은 유지", async () => {
    const t = await rendered();
    await recheckImage(db, t.actor, t.project.id, { image_id: t.img.id });
    await drainJobs(t.deps, RUN);
    const reviews = await db.select().from(schema.imageReviews).where(eq(schema.imageReviews.imageId, t.img.id));
    expect(reviews).toHaveLength(2);
    expect(reviews.filter((r) => !r.supersededAt)).toHaveLength(1);
    expect(stageOf(await t.view(), "image").status).toBe("selected");
    expect((await listHistory(db, t.user.id, t.project.id)).find((e) => e.event === "check-image")!.payload).toMatchObject({ previous: { status: "pass" } });
  });

  it("개별 재생성: 사유 필수, 장면 지정, 새 버전, 이미지 선택 해제", async () => {
    const t = await rendered();
    expect((await errorOf(regenerateImage(db, t.actor, t.project.id, { image_id: t.img.id, reason: "" }))).message).toContain("사유");
    await regenerateImage(db, t.actor, t.project.id, { image_id: t.img.id, reason: "손 위치가 어색함", template: "cover_view" });
    expect(stageOf(await t.view(), "image").selection).toBeNull();
    await drainJobs(t.deps, RUN);
    const d = await imageDetails(db, t.user.id, t.project.id);
    const now = d.images.find((i) => i.variant_id === t.variant.id && i.slot_key === "pod_hero/0/main")!;
    expect(now.version).toBe(2);
    expect(now.regeneration_reason).toBe("손 위치가 어색함");
    expect((now.scene_spec as { template: string }).template).toBe("cover_view");
    expect(now.prompt_text).toContain("재생성 사유: 손 위치가 어색함");
    // 다시 고를 수 있음(재생성한 이미지도 최신으로 판정)
    await selectCandidate(db, t.actor, t.project.id, { stage: "image", variant_id: t.variant.id, reviewer: "검수", note: "다시 선택" });
    expect(stageOf(await t.view(), "image").status).toBe("selected");
  });

  it("생성 이미지 파일은 소유자만", async () => {
    const t = await rendered();
    expect((await readImageFile(db, t.deps.blobs, t.user.id, t.project.id, t.img.id)).mime).toBe("image/png");
    const stranger = await makeUser(db);
    expect((await errorOf(readImageFile(db, t.deps.blobs, stranger.id, t.project.id, t.img.id))).status).toBe(404);
    const open = await db.select().from(schema.images).where(and(eq(schema.images.projectId, t.project.id), isNull(schema.images.supersededAt)));
    expect(open.length).toBe(6);
  });
});
