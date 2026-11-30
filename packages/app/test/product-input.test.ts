import { afterAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  AppError,
  analyzeFeatures,
  buildProjectView,
  confirmFeatures,
  drainJobs,
  enqueueRender,
  listHistory,
  proposeFeatureFields,
  readReferenceFile,
  requestGenerate,
  saveFeatureDraft,
  selectCandidate,
  updatePodReferences,
  updateProductReferences,
  type AiCallRecord,
  type TextModel,
  type TextRequest,
} from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, confirmProductForImages, makeDeps, makeProject, makeUser, samplePhoto, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

class ScriptedModel implements TextModel {
  provider = "fake";
  model = "scripted-vision";
  requests: TextRequest[] = [];
  during?: () => Promise<void>;
  constructor(private readonly answer: (req: TextRequest) => unknown) {}
  async generateJson(req: TextRequest) {
    this.requests.push(req);
    if (this.during) await this.during();
    const call: AiCallRecord = { purpose: req.purpose, provider: "fake", model: this.model, promptSha256: "a".repeat(64), outcome: "ok" };
    return { data: this.answer(req), calls: [call] };
  }
}

async function setup() {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const deps = makeDeps(db);
  const view = () => buildProjectView(db, user.id, project.id);
  const v = await view();
  const fold = v.products.find((p) => p.key === "p1")!;
  const buds = v.products.find((p) => p.key === "p2")!;
  return { user, project, actor, deps, view, fold, buds };
}

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );

describe("제품 레퍼런스(F-19, F-20)", () => {
  it("추가: 정규화·품질 경고 저장, 같은 사진은 거부, 제품마다 6장, 역할 변경, 삭제 후에도 파일은 남음", async () => {
    const t = await setup();
    const add = async (seed: number, role = "product") => updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "add", name: `p${seed}.png`, data_base64: await samplePhoto(seed), role });
    await add(1);
    let v = await t.view();
    const ref = v.products.find((p) => p.id === t.fold.id)!.references[0]!;
    expect(ref).toMatchObject({ name: "p1.png", role: "product", quality_warnings: [] });
    expect((await errorOf(add(1))).message).toBe("이미 등록된 레퍼런스입니다.");
    for (let i = 2; i <= 6; i++) await add(i, i % 2 ? "color" : "style");
    expect((await errorOf(add(7))).message).toContain("6장");

    await updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "role", ref_id: ref.id, role: "style" });
    v = await t.view();
    expect(v.products.find((p) => p.id === t.fold.id)!.references.find((r) => r.name === "p1.png")!.role).toBe("style");

    await updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "remove", ref_id: v.products.find((p) => p.id === t.fold.id)!.references[0]!.id });
    v = await t.view();
    expect(v.products.find((p) => p.id === t.fold.id)!.references).toHaveLength(5);
    // 닫힌 행의 파일도 읽을 수 있음(보관 라운드 참조)
    const file = await readReferenceFile(db, t.deps.blobs, t.user.id, t.project.id, ref.id);
    expect(file.mime).toBe("image/jpeg");
    const stranger = await makeUser(db);
    expect((await errorOf(readReferenceFile(db, t.deps.blobs, stranger.id, t.project.id, ref.id))).status).toBe(404);
    const events = (await listHistory(db, t.user.id, t.project.id)).filter((e) => e.event === "product_references_updated");
    expect(events.length).toBe(8);
  });

  it("레퍼런스를 바꾸면 그 제품의 특징 초안이 지워짐", async () => {
    const t = await setup();
    await proposeFeatureFields(db, null, t.actor, t.project.id, t.fold.id, { mode: "category" });
    expect((await t.view()).products.find((p) => p.id === t.fold.id)!.features.draft).not.toBeNull();
    await updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "add", name: "a.png", data_base64: await samplePhoto(9) });
    expect((await t.view()).products.find((p) => p.id === t.fold.id)!.features.draft).toBeNull();
  });
});

describe("제품 특징(R-04)", () => {
  it("필드 제안: AI가 아는 제품이면 그 필드, 모르면 카테고리 기본 필드, 제공자 없으면 503", async () => {
    const t = await setup();
    const known = new ScriptedModel(() => ({ known_product: true, fields: [{ label: "접힘 형태" }, { label: "힌지" }, { label: "커버 화면" }] }));
    expect((await proposeFeatureFields(db, known, t.actor, t.project.id, t.fold.id, { mode: "ai" })).fallback).toBe(false);
    let draft = (await t.view()).products.find((p) => p.id === t.fold.id)!.features.draft!;
    expect((draft.fields as { label: string; source: string }[]).map((f) => [f.label, f.source])).toEqual([
      ["접힘 형태", "ai_proposal"],
      ["힌지", "ai_proposal"],
      ["커버 화면", "ai_proposal"],
    ]);
    const unknown = new ScriptedModel(() => ({ known_product: false, fields: [] }));
    expect((await proposeFeatureFields(db, unknown, t.actor, t.project.id, t.fold.id, { mode: "ai" })).fallback).toBe(true);
    draft = (await t.view()).products.find((p) => p.id === t.fold.id)!.features.draft!;
    expect((draft.fields as { source: string }[]).every((f) => f.source === "category_default")).toBe(true);
    expect((await errorOf(proposeFeatureFields(db, null, t.actor, t.project.id, t.fold.id, { mode: "ai" }))).status).toBe(503);
    const calls = await db.select().from(schema.aiCalls).where(and(eq(schema.aiCalls.projectId, t.project.id), eq(schema.aiCalls.purpose, "features.fields")));
    expect(calls).toHaveLength(2);
  });

  it("채우기: 레퍼런스 이미지를 product→color→style 순서로 첨부, 보이지 않는 속성은 not_visible", async () => {
    const t = await setup();
    await updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "add", name: "style.png", data_base64: await samplePhoto(21), role: "style" });
    await updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "add", name: "shape.png", data_base64: await samplePhoto(22), role: "product" });
    await saveFeatureDraft(db, t.actor, t.project.id, t.fold.id, { fields: [{ id: "f_hinge", label: "힌지" }, { id: "f_back", label: "후면" }], uncertainties: "" });
    const vision = new ScriptedModel(() => ({ fields: [{ id: "f_hinge", value: "물방울형 힌지", status: "filled" }, { id: "f_back", value: "", status: "not_visible" }], uncertainties: "후면 사진 없음" }));
    await analyzeFeatures(db, vision, t.deps.blobs, t.actor, t.project.id, t.fold.id, {});
    const req = vision.requests[0]!;
    expect(req.images).toHaveLength(2);
    expect(req.user.indexOf("shape.png")).toBeLessThan(req.user.indexOf("style.png"));
    expect(req.system).toContain("보이는 것만");
    const draft = (await t.view()).products.find((p) => p.id === t.fold.id)!.features.draft!;
    expect(draft.phase).toBe("filled");
    expect(draft.uncertainties).toBe("후면 사진 없음");
    expect((draft.fields as { status: string }[]).map((f) => f.status)).toEqual(["filled", "not_visible"]);
  });

  it("분석하는 동안 레퍼런스가 바뀌면 결과를 거부(호출은 기록)", async () => {
    const t = await setup();
    await updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "add", name: "a.png", data_base64: await samplePhoto(31) });
    await saveFeatureDraft(db, t.actor, t.project.id, t.fold.id, { fields: [{ id: "f_a", label: "힌지" }], uncertainties: "" });
    const vision = new ScriptedModel(() => ({ fields: [{ id: "f_a", value: "x", status: "filled" }], uncertainties: "" }));
    vision.during = async () => {
      await updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "add", name: "b.png", data_base64: await samplePhoto(32) });
    };
    const err = await errorOf(analyzeFeatures(db, vision, t.deps.blobs, t.actor, t.project.id, t.fold.id, {}));
    expect(err.status).toBe(409);
    expect(err.message).toContain("분석하는 동안");
    const calls = await db.select().from(schema.aiCalls).where(and(eq(schema.aiCalls.projectId, t.project.id), eq(schema.aiCalls.purpose, "features.fill")));
    expect(calls).toHaveLength(1);
  });

  it("수정 요청: 지시가 프롬프트에 들어가고 바뀐 필드만 기록", async () => {
    const t = await setup();
    await updateProductReferences(db, t.deps.blobs, t.actor, t.project.id, t.fold.id, { action: "add", name: "a.png", data_base64: await samplePhoto(41) });
    await saveFeatureDraft(db, t.actor, t.project.id, t.fold.id, { fields: [{ id: "f_a", label: "힌지", value: "물방울", status: "filled" }, { id: "f_b", label: "색", value: "검정 계열", status: "filled" }], uncertainties: "" });
    const vision = new ScriptedModel(() => ({ fields: [{ id: "f_a", value: "물방울", status: "filled" }, { id: "f_b", value: "짙은 남색 계열", status: "filled" }], uncertainties: "" }));
    await analyzeFeatures(db, vision, t.deps.blobs, t.actor, t.project.id, t.fold.id, { instruction: "색을 다시 봐 주세요" });
    expect(vision.requests[0]!.user).toContain("색을 다시 봐 주세요");
    const [row] = await db.select().from(schema.productFeatureSets).where(eq(schema.productFeatureSets.productId, t.fold.id)).orderBy(schema.productFeatureSets.at);
    const rows = await db.select().from(schema.productFeatureSets).where(eq(schema.productFeatureSets.productId, t.fold.id));
    expect(row).toBeDefined();
    expect(rows.find((r) => r.aiCallId)!.editedFields).toEqual(["f_b"]);
  });

  it("확정: 조건 미달이면 거부, 확정 뒤 편집하면 게이트가 막고, 다시 확정하면 그 제품 이미지만 stale", async () => {
    const t = await setup();
    expect((await errorOf(confirmFeatures(db, t.actor, t.project.id, t.fold.id, {}))).message).toBe("확정할 특징 초안이 없습니다.");
    // 두 제품 모두 확정 → 순서·카피·이미지 연출 → 렌더 → 선택
    await confirmProductForImages(db, t.deps, t.actor, t.project.id, t.fold.id, 1);
    await confirmProductForImages(db, t.deps, t.actor, t.project.id, t.buds.id, 2);
    expect((await t.view()).image_gate).toEqual([]);
    for (const stage of ["order", "copy", "image"] as const) {
      await requestGenerate(db, t.actor, t.project.id, { stage });
      await drainJobs(t.deps, RUN);
      if (stage !== "image") {
        const v = await t.view();
        await selectCandidate(db, t.actor, t.project.id, { stage, variant_id: stageOf(v, stage).generation!.variants[0]!.id, reviewer: "검수", note: "선택" });
      }
    }
    await enqueueRender(db, t.actor, t.project.id);
    await drainJobs(t.deps, RUN);

    // 버즈 특징을 고치면(확정 전) image 생성 게이트가 막음
    await saveFeatureDraft(db, t.actor, t.project.id, t.buds.id, { fields: [{ id: "f_shape", label: "전체 형태", value: "콩 모양", status: "filled" }], uncertainties: "" });
    let v = await t.view();
    expect(v.image_gate.join()).toContain("편집 중인 특징이 확정본과 다릅니다");
    expect(v.products.find((p) => p.id === t.buds.id)!.features.draft_differs).toBe(true);

    await confirmFeatures(db, t.actor, t.project.id, t.buds.id, {});
    const imgs = await db.select().from(schema.images).where(and(eq(schema.images.projectId, t.project.id), isNull(schema.images.supersededAt)));
    expect(imgs.filter((i) => i.slotKey.startsWith("pod_grid")).every((i) => i.status === "stale")).toBe(true);
    expect(imgs.filter((i) => i.slotKey.startsWith("pod_hero")).every((i) => i.status === "done")).toBe(true);
    v = await t.view();
    expect(v.image_gate).toEqual([]);
    const ev = (await listHistory(db, t.user.id, t.project.id)).find((e) => e.event === "product_features_changed")!;
    expect(ev.payload).toMatchObject({ values_changed: true });
  });
});

describe("POD 연출 레퍼런스(F-21)", () => {
  it("이미지 슬롯이 있는 POD에만, 최대 3장, 바꾸면 image 단계 무효화", async () => {
    const t = await setup();
    const add = async (pod: string, seed: number) => updatePodReferences(db, t.deps.blobs, t.actor, t.project.id, { action: "add", pod_id: pod, name: `s${seed}.png`, data_base64: await samplePhoto(seed) });
    expect((await errorOf(add("pod_legal", 1))).message).toContain("이미지 슬롯이 없는 POD");
    for (let i = 1; i <= 3; i++) await add("pod_hero", 50 + i);
    expect((await errorOf(add("pod_hero", 60))).message).toContain("3장");
    const v = await t.view();
    expect(v.pod_style_references).toHaveLength(3);
    expect((await listHistory(db, t.user.id, t.project.id))[0]!.event).toBe("pod_style_references_updated");
  });
});
