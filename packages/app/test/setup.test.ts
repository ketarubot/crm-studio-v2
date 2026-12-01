import { afterAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  AppError,
  buildProjectView,
  createExampleProject,
  drainJobs,
  listHistory,
  requestGenerate,
  selectCandidate,
  updateBrief,
  updatePods,
  updateSettings,
} from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, makeDeps, makeProject, makeUser, stageOf, threePodInput } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

async function withOrderSelected() {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  await requestGenerate(db, actor, project.id, { stage: "order" });
  await drainJobs(makeDeps(db), RUN);
  const v = await buildProjectView(db, user.id, project.id);
  await selectCandidate(db, actor, project.id, { stage: "order", variant_id: stageOf(v, "order").generation!.variants[0]!.id, reviewer: "검수", note: "선택" });
  return { user, project, actor, view: () => buildProjectView(db, user.id, project.id) };
}

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );

describe("브리프 수정(F-09)", () => {
  it("내용이 바뀌면 revision+1, 모든 생성 단계 보관, brief_updated(이전 값 포함)", async () => {
    const t = await withOrderSelected();
    const before = await t.view();
    await updateBrief(db, t.actor, t.project.id, { brief: { persona: "work", intensity: "high" } });
    const v = await t.view();
    expect(v.revision).toBe(before.revision + 1);
    expect(stageOf(v, "order").generation).toBeNull();
    expect(stageOf(v, "order").status).toBe("ready");
    expect(v.rounds.map((r) => r.stage)).toEqual(["order"]);
    const ev = (await listHistory(db, t.user.id, t.project.id)).find((e) => e.event === "brief_updated")!;
    expect(ev.payload).toMatchObject({ before: { persona: "gaming" }, after: { persona: "work" } });
  });

  it("같은 내용이면 아무것도 보관하지 않음", async () => {
    const t = await withOrderSelected();
    await updateBrief(db, t.actor, t.project.id, { brief: { persona: "gaming", intensity: "medium" } });
    expect(stageOf(await t.view(), "order").status).toBe("selected");
  });

  it("직접 작성 페르소나는 설명이 필요", async () => {
    const t = await withOrderSelected();
    const err = await errorOf(updateBrief(db, t.actor, t.project.id, { brief: { persona: "custom" } }));
    expect(String((err as unknown as Error).message)).toContain("직접 작성 페르소나");
  });
});

describe("POD 구조 저장(R-01)", () => {
  it("새 버전 저장, 모든 생성 단계 보관, pods_updated. 보관된 라운드는 당시 버전을 가리킴", async () => {
    const t = await withOrderSelected();
    const pods: Record<string, unknown>[] = threePodInput().pods;
    pods[2]!.locked_position = true;
    await updatePods(db, t.actor, t.project.id, { pods });
    const v = await t.view();
    expect(v.pod_version).toBe(2);
    expect(stageOf(v, "order").status).toBe("ready");
    const [old] = await db.select().from(schema.generations).where(eq(schema.generations.id, v.rounds[0]!.id));
    expect(old!.podVersion).toBe(1);
    expect((await listHistory(db, t.user.id, t.project.id)).some((e) => e.event === "pods_updated")).toBe(true);
  });

  it("POD를 1개로 줄이면 순서는 자동 선택(건너뜀)", async () => {
    const t = await withOrderSelected();
    await updatePods(db, t.actor, t.project.id, { pods: [threePodInput().pods[2]] });
    const v = await t.view();
    expect(stageOf(v, "order").status).toBe("skipped");
    expect(stageOf(v, "copy").status).toBe("ready");
    expect(v.estimate.stages[0]).toMatchObject({ skipped: true });
  });

  it("없는 제품을 연결하거나 슬롯 없는 POD는 거부, 프로젝트는 그대로", async () => {
    const t = await withOrderSelected();
    const bad = threePodInput().pods;
    bad[0]!.products = ["p9"];
    expect((await errorOf(updatePods(db, t.actor, t.project.id, { pods: bad }))).status).toBe(400);
    const empty = [{ id: "pod_x", label: "x", type: "text" }];
    expect((await errorOf(updatePods(db, t.actor, t.project.id, { pods: empty }))).message).toContain("슬롯이 하나도 없는 POD");
    expect(stageOf(await t.view(), "order").status).toBe("selected");
  });
});

describe("언어·채점 설정(R-02, R-07)", () => {
  it("대상 언어 추가는 생성 결과 유지, settings_updated 기록", async () => {
    const t = await withOrderSelected();
    await updateSettings(db, t.actor, t.project.id, { target_locales: ["en-US"] });
    const v = await t.view();
    expect(v.settings.target_locales).toEqual(["en-US"]);
    expect(stageOf(v, "order").status).toBe("selected");
    expect((await listHistory(db, t.user.id, t.project.id))[0]!.event).toBe("settings_updated");
  });

  it("베이스 언어 변경은 구조 변경처럼 모든 단계 보관, 슬롯 길이 기준도 새 버전으로", async () => {
    const t = await withOrderSelected();
    await updateSettings(db, t.actor, t.project.id, { source_locale: "en-US", base_locale: "en-US" });
    const v = await t.view();
    expect(stageOf(v, "order").status).toBe("ready");
    expect(v.pod_version).toBe(2);
    // "최대 10% 결제일 할인": 한국어 정책(공백 제외) 10자 → en-US 정책(공백 포함) 13자, 기본 최대 길이 = max(ceil(13×1.3), 13+4) = 17
    const body = v.slots.find((s) => s.slot_key === "pod_hero/0/body")!;
    expect(body.max_length).toBe(17);
  });

  it("정책 파일 없는 로케일·대상에 베이스 언어 포함은 거부", async () => {
    const t = await withOrderSelected();
    expect((await errorOf(updateSettings(db, t.actor, t.project.id, { target_locales: ["fr-FR"] }))).message).toContain("정책 파일이 없는 로케일");
    expect((await errorOf(updateSettings(db, t.actor, t.project.id, { target_locales: ["ko-KR"] }))).message).toContain("베이스 언어");
  });

  it("채점 설정은 무효화 없음, 남의 채점 기준은 거부", async () => {
    const t = await withOrderSelected();
    await updateSettings(db, t.actor, t.project.id, { scoring: { enabled: true, threshold: 80 } });
    const v = await t.view();
    expect(v.settings.scoring).toMatchObject({ enabled: true, threshold: 80 });
    expect(stageOf(v, "order").status).toBe("selected");
    const other = await makeUser(db);
    const ex = await createExampleProject(db, other.id);
    const otherRubric = (await buildProjectView(db, other.id, ex.id)).settings.scoring as { rubric_id: string };
    const err = await errorOf(updateSettings(db, t.actor, t.project.id, { scoring: { rubric_id: otherRubric.rubric_id } }));
    expect(err.message).toBe("채점 기준을 찾을 수 없습니다.");
  });
});

describe("예제로 시작(R-05)", () => {
  it("예제 제품·POD 구조·페르소나·채점 기준·배치가 채워지고, 채점은 꺼짐", async () => {
    const user = await makeUser(db);
    const p = await createExampleProject(db, user.id);
    const v = await buildProjectView(db, user.id, p.id);
    expect(v.products.map((x) => x.name)).toEqual(["갤럭시 Z 폴드8"]);
    expect(v.pods).toHaveLength(5);
    expect(v.pods.every((pod) => pod.layout_hint)).toBe(true);
    expect(v.brief).toMatchObject({ persona: "gaming" });
    expect(v.settings.scoring).toMatchObject({ enabled: false, threshold: 70 });
    expect(v.sources[0]!.kind).toBe("preset");
    expect(v.estimate.images).toBe(9); // 후보 3 × 이미지 슬롯 3
    // 같은 계정에서 다시 만들면 프리셋 채점 기준은 재사용
    await createExampleProject(db, user.id);
    const rubrics = await db.select().from(schema.rubrics).where(and(eq(schema.rubrics.ownerId, user.id), isNull(schema.rubrics.archivedAt)));
    expect(rubrics).toHaveLength(1);
  });
});

describe("채점 설정 부분 수정", () => {
  it("일부 키만 보내면 나머지 채점 설정은 그대로(회귀)", async () => {
    const t = await withOrderSelected();
    await updateSettings(db, t.actor, t.project.id, { scoring: { enabled: true, threshold: 75 } });
    await updateSettings(db, t.actor, t.project.id, { scoring: { scope: ["assembly"] } });
    expect((await t.view()).settings.scoring).toMatchObject({ enabled: true, threshold: 75, scope: ["assembly"] });
  });
});
