import { afterAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  AppError,
  PlaywrightRasterizer,
  approveRender,
  assemblyPreview,
  assemblyView,
  buildProjectView,
  drainJobs,
  editAssembly,
  listHistory,
  readAssemblyFile,
  regenerateAssemblyImage,
  renderFreePods,
  requestGenerate,
  selectCandidate,
  type PodRasterizer,
} from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, confirmProductForImages, makeDeps, makeProject, makeUser, samplePhoto, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

/** 합성 래스터라이저: HTML 길이로 색을 바꾼 PNG(AI·브라우저 없음) */
class FakeRasterizer implements PodRasterizer {
  calls: string[] = [];
  async rasterize(html: string, width: number, scale: number) {
    this.calls.push(html);
    const png = await sharp({ create: { width: width * scale, height: 400 * scale, channels: 3, background: { r: html.length % 255, g: 90, b: 140 } } }).png().toBuffer();
    return { png: new Uint8Array(png), width: width * scale, height: 400 * scale };
  }
}

const SRC = { image: (id: string) => `/m/${id}`, blob: (sha: string) => `/f/${sha}` };

async function assembled() {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const deps = makeDeps(db);
  const view = () => buildProjectView(db, user.id, project.id);
  for (const [i, pr] of (await view()).products.entries()) await confirmProductForImages(db, deps, actor, project.id, pr.id, i + 30);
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
  const asm = () => assemblyView(db, user.id, project.id).then((a) => a!);
  const edit = (ops: unknown[], reviewer = "김검수") => editAssembly(db, deps.blobs, actor, project.id, { ops, reviewer });
  return { user, project, actor, deps, view, asm, edit };
}

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );

describe("조립본 만들기", () => {
  it("이미지까지 고르면 선택된 순서·카피·이미지로 조립본이 생김(spec·legal은 원문, 제목 포함)", async () => {
    const t = await assembled();
    const a = await t.asm();
    expect(a.pods.map((p) => p.pod_id)).toHaveLength(3);
    const v = await t.view();
    const copyPayload = stageOf(v, "copy").generation!.variants[0]!.payload as { subject: string; slots: Record<string, string> };
    expect(a.subject.text).toBe(copyPayload.subject);
    const hero = a.pods.find((p) => p.pod_id === "pod_hero")!;
    expect(hero.slots.find((s) => s.slot_key === "pod_hero/0/headline")!.text).toBe(copyPayload.slots["pod_hero/0/headline"]);
    expect(a.pods.find((p) => p.pod_id === "pod_legal")!.slots[0]!.text).toBe("이벤트는 조기 종료될 수 있습니다.");
    expect(hero.slots.find((s) => s.kind === "image")!.image_id).toBeTruthy();
  });
});

describe("조립 전면 수정(R-10)", () => {
  it("카피를 고치면 그 자리에서 사실 검사, 위반은 남기고(승인 차단 대상) 차이를 기록, 앞 단계는 유지", async () => {
    const t = await assembled();
    await t.edit([{ op: "copy", slot_key: "pod_hero/0/body", text: "최대 50% 결제일 할인" }]);
    const a = await t.asm();
    const slot = a.pods.find((p) => p.pod_id === "pod_hero")!.slots.find((s) => s.slot_key === "pod_hero/0/body")!;
    expect(slot.edited).toBe(true);
    expect(slot.policy_issues[0]).toContain("50%");
    expect(a.policy_blocking).toEqual(["pod_hero/0/body"]);
    expect(a.edits[0]).toMatchObject({ target: "pod_hero/0/body", field: "text", after: "최대 50% 결제일 할인", reviewer: "김검수" });
    expect(stageOf(await t.view(), "copy").status).toBe("selected");
    // 고지(legal)도 사람은 고칠 수 있음
    await t.edit([{ op: "copy", slot_key: "pod_legal/0/legal", text: "이벤트는 당사 사정에 따라 조기 종료될 수 있습니다." }]);
    expect((await t.asm()).pods.find((p) => p.pod_id === "pod_legal")!.slots[0]!.edited).toBe(true);
    expect((await listHistory(db, t.user.id, t.project.id))[0]!.event).toBe("assembly_edited");
  });

  it("다른 후보 카피·이미지로 교체, 원래 이미지로 되돌리기", async () => {
    const t = await assembled();
    const v = await t.view();
    const other = stageOf(v, "copy").generation!.variants[2]!;
    await t.edit([{ op: "copy_from", slot_key: "$subject", variant_id: other.id }]);
    expect((await t.asm()).subject.text).toBe((other.payload as { subject: string }).subject);
    const img2 = stageOf(v, "image").generation!.variants[1]!;
    await t.edit([{ op: "image_from", slot_key: "pod_hero/0/main", variant_id: img2.id }]);
    let s = (await t.asm()).pods.find((p) => p.pod_id === "pod_hero")!.slots.find((x) => x.kind === "image")!;
    expect(s.image_id).not.toBe(s.original_image_id);
    await t.edit([{ op: "image_original", slot_key: "pod_hero/0/main" }]);
    s = (await t.asm()).pods.find((p) => p.pod_id === "pod_hero")!.slots.find((x) => x.kind === "image")!;
    expect(s.image_id).toBe(s.original_image_id);
  });

  it("순서: 고정 POD는 못 옮김. 자르기는 파생 파일을 만들고, 업로드 사진도 쓸 수 있음", async () => {
    const t = await assembled();
    await t.edit([{ op: "order", order: ["pod_grid", "pod_hero", "pod_legal"] }]);
    expect((await t.asm()).pods.map((p) => p.pod_id)).toEqual(["pod_grid", "pod_hero", "pod_legal"]);
    await t.edit([{ op: "image_crop", slot_key: "pod_hero/0/main", crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } }]);
    const crop = (await t.asm()).pods.find((p) => p.pod_id === "pod_hero")!.slots.find((x) => x.kind === "image")!.crop as { sha: string };
    expect(crop.sha).toMatch(/^[0-9a-f]{64}$/);
    expect((await readAssemblyFile(db, t.deps.blobs, t.user.id, t.project.id, crop.sha)).mime).toBe("image/jpeg");
    await t.edit([{ op: "image_upload", slot_key: "pod_grid/0/main", name: "buds.png", data_base64: await samplePhoto(99) }]);
    const up = (await t.asm()).pods.find((p) => p.pod_id === "pod_grid")!.slots.find((x) => x.kind === "image")!;
    expect(up.upload_sha).toMatch(/^[0-9a-f]{64}$/);
    expect((await errorOf(t.edit([{ op: "crop_bad" }]))).message).toBeTruthy();
    const stranger = await makeUser(db);
    expect((await errorOf(readAssemblyFile(db, t.deps.blobs, stranger.id, t.project.id, crop.sha))).status).toBe(404);
  });

  it("javascript: 링크 거부, http 링크 저장", async () => {
    const t = await assembled();
    expect((await errorOf(t.edit([{ op: "link", pod_id: "pod_hero", url: "javascript:alert(1)" }]))).message).toContain("http");
    await t.edit([{ op: "link", pod_id: "pod_hero", url: "https://example.com/e" }]);
    expect((await t.asm()).pods.find((p) => p.pod_id === "pod_hero")!.link).toBe("https://example.com/e");
  });
});

describe("배치·가독성(R-11~R-13)", () => {
  it("오버레이로 바꾸면 계산 검사 결과가 생기고 assembly_layout_changed, 프리셋 적용", async () => {
    const t = await assembled();
    await t.edit([{ op: "layout", pod_id: "pod_hero", layout: "overlay", overlay: { v: "middle", h: "center", scrim: false, mobile_stack: false, text_color: "light" } }]);
    const hero = (await t.asm()).pods.find((p) => p.pod_id === "pod_hero")!;
    expect(hero.layout).toBe("overlay");
    expect(hero.readability.find((r) => r.kind === "computed")).toBeDefined();
    expect((await listHistory(db, t.user.id, t.project.id))[0]!.event).toBe("assembly_layout_changed");
    await t.edit([{ op: "layout_preset", preset: "alternate" }]);
    const a = await t.asm();
    expect(a.pods.filter((p) => p.pod_id !== "pod_legal").map((p) => p.layout).sort()).toEqual(["image_left", "image_right"]);
    expect(a.pods.find((p) => p.pod_id === "pod_legal")!.layout).toBe("text_top");
  });

  it("자유 배치: 기본 레이어·alt 초안, 렌더링 결과를 언어별로 고정하고 미리보기·이메일에 씀, 이미지 위주 경고", async () => {
    const t = await assembled();
    await t.edit([{ op: "layout", pod_id: "pod_hero", mode: "free" }, { op: "layout", pod_id: "pod_grid", mode: "free" }]);
    let a = await t.asm();
    const hero = a.pods.find((p) => p.pod_id === "pod_hero")!;
    expect((hero.free_layers as { layers: unknown[] }).layers.length).toBeGreaterThan(1);
    expect(hero.alt_text.length).toBeGreaterThan(0);
    expect(a.free_render_stale.sort()).toEqual(["pod_grid", "pod_hero"]);
    expect(a.image_heavy?.message).toContain("스팸");
    const raster = new FakeRasterizer();
    expect((await renderFreePods(db, t.deps.blobs, raster, t.actor, t.project.id)).rendered).toBe(2);
    expect(raster.calls[0]).toContain("data:image/");
    expect((await renderFreePods(db, t.deps.blobs, raster, t.actor, t.project.id)).rendered).toBe(0); // 같은 입력은 다시 안 함
    a = await t.asm();
    expect(a.free_render_stale).toEqual([]);
    const preview = await assemblyPreview(db, t.user.id, t.project.id, SRC);
    expect(preview.pods.pod_hero).toContain("/f/");
    expect(preview.html).toContain(`alt="${hero.alt_text.replace(/&/g, "&amp;")}`);
    // 텍스트를 고치면 다시 렌더링 필요
    await t.edit([{ op: "copy", slot_key: "pod_hero/0/headline", text: "더 큰 화면" }]);
    expect((await t.asm()).free_render_stale).toEqual(["pod_hero"]);
    expect((await errorOf(renderFreePods(db, t.deps.blobs, null, t.actor, t.project.id))).status).toBe(503);
  });

  it("실제 Playwright로 자유 배치 POD를 2배 해상도 PNG로 렌더링", async () => {
    const r = new PlaywrightRasterizer();
    try {
      const out = await r.rasterize('<!DOCTYPE html><html><body style="margin:0"><div style="width:600px;height:300px;background:#123456"></div></body></html>', 600, 2);
      const meta = await sharp(Buffer.from(out.png)).metadata();
      expect([meta.width, meta.height]).toEqual([1200, 600]);
    } finally {
      await r.close();
    }
  }, 60_000);
});

describe("조립 이미지 재생성(A3)과 초기화", () => {
  it("조립에서 다시 만든 이미지는 조립 소유: 이미지 단계 선택 유지", async () => {
    const t = await assembled();
    await regenerateAssemblyImage(db, t.actor, t.project.id, { slot_key: "pod_hero/0/main", reason: "배경을 더 밝게" });
    await drainJobs(t.deps, RUN);
    const a = await t.asm();
    const s = a.pods.find((p) => p.pod_id === "pod_hero")!.slots.find((x) => x.kind === "image")!;
    const [img] = await db.select().from(schema.images).where(eq(schema.images.id, s.image_id!));
    expect(img!.assemblyId).toBe(a.id);
    expect(img!.variantId).toBeNull();
    expect(stageOf(await t.view(), "image").status).toBe("selected");
  });

  it("이미지 선택을 바꾸면 조립본은 초기화되고 새로 만들어짐(수정 내용은 이전 조립본에 남음)", async () => {
    const t = await assembled();
    await t.edit([{ op: "copy", slot_key: "pod_hero/0/headline", text: "직접 쓴 제목" }]);
    const before = (await t.asm()).id;
    const v = await t.view();
    await selectCandidate(db, t.actor, t.project.id, { stage: "image", variant_id: stageOf(v, "image").generation!.variants[1]!.id, reviewer: "검수", note: "바꿈" });
    const after = await t.asm();
    expect(after.id).not.toBe(before);
    expect(after.pods.find((p) => p.pod_id === "pod_hero")!.slots.find((s) => s.slot_key === "pod_hero/0/headline")!.edited).toBe(false);
    const [old] = await db.select().from(schema.assemblies).where(eq(schema.assemblies.id, before));
    expect(old!.resetAt).not.toBeNull();
    const kept = await db.select().from(schema.assemblyEdits).where(and(eq(schema.assemblyEdits.assemblyId, before)));
    expect(kept.length).toBe(1);
    expect(await db.select().from(schema.assemblies).where(and(eq(schema.assemblies.projectId, t.project.id), isNull(schema.assemblies.resetAt)))).toHaveLength(1);
  });
});
