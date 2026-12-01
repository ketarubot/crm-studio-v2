import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  AppError,
  LoopCandidateGenerator,
  ProviderError,
  buildProjectView,
  drainJobs,
  editCandidate,
  listHistory,
  listRounds,
  requestGenerate,
  saveFeedback,
  selectCandidate,
  suggestCandidate,
  type AiCallRecord,
  type TextModel,
  type TextRequest,
} from "../src/index.js";
import { testDb } from "../../../test/db.js";
import { RUN, makeDeps, makeProject, makeUser, stageOf } from "./fixtures.js";

const h = testDb();
afterAll(() => h.close());
const db = h.db;

/** 프롬프트를 보고 답하는 합성 텍스트 모델(AI 호출 없음) */
class ScriptedModel implements TextModel {
  provider = "fake";
  model = "scripted-1";
  requests: TextRequest[] = [];
  constructor(private readonly answer: (req: TextRequest, n: number) => unknown) {}
  async generateJson(req: TextRequest) {
    this.requests.push(req);
    const call: AiCallRecord = { purpose: req.purpose, provider: "fake", model: this.model, promptSha256: "h".repeat(64), outcome: "ok", attempt: req.attempt ?? null, responseId: `r${this.requests.length}` };
    const data = this.answer(req, this.requests.length);
    if (data instanceof ProviderError) throw data;
    return { data, calls: [call] };
  }
}

const strategyIndex = (req: TextRequest) => Number((req.attempt as { variant_index: number }).variant_index);

/** 3 POD 픽스처에 맞는 카피 답변(원문 단어를 돌려 길이·수치 유지) */
const COPY = [
  { h: "펼치는 순간 큰 화면", b: "최대 10% 결제일 할인", g: "버즈를 함께", s: "폴드8 사전 구매 혜택" },
  { h: "큰 화면을 펼쳐요", b: "결제일엔 10% 덜 내요", g: "짝꿍은 버즈", s: "폴드8 혜택을 확인하세요" },
  { h: "영상이 넓어진다", b: "카드 결제 시 10% 혜택", g: "버즈도 같이", s: "지금 폴드8 혜택 보기" },
];
const copyAnswer = (i: number, override: Partial<(typeof COPY)[number]> = {}) => {
  const c = { ...COPY[i]!, ...override };
  return { title: `${i + 1}안`, reason: "페르소나 관심사", subject: c.s, slots: [{ slot_key: "pod_hero/0/headline", text: c.h }, { slot_key: "pod_hero/0/body", text: c.b }, { slot_key: "pod_grid/0/headline", text: c.g }] };
};
const orderAnswer = (req: TextRequest) => {
  const list = /\[허용 순서 목록\][^\n]*\n((?:\d\..*\n?)+)/.exec(req.user)![1]!.trim().split("\n");
  const line = list[strategyIndex(req)]!.replace(/^\d\.\s*/, "");
  return { title: `${strategyIndex(req) + 1}안`, reason: "흐름에 맞춤", order: line.split(" > ") };
};

async function setup(answer: (req: TextRequest, n: number) => unknown) {
  const user = await makeUser(db);
  const project = await makeProject(db, user.id);
  const actor = { ownerId: user.id, actorUserId: user.id };
  const model = new ScriptedModel(answer);
  const deps = makeDeps(db, { generator: new LoopCandidateGenerator(model) } as never);
  const view = () => buildProjectView(db, user.id, project.id);
  return { user, project, actor, model, deps, view };
}

describe("텍스트 생성(F-10, F-11) 실제 루프", () => {
  it("order: 허용 순서 목록에서 고르고, 다양성 리포트·호출 수를 생성 결과에 저장", async () => {
    const t = await setup((req) => orderAnswer(req));
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs(t.deps, RUN);
    const v = await t.view();
    const gen = stageOf(v, "order").generation!;
    expect(gen.variants).toHaveLength(3);
    expect(new Set(gen.variants.map((x) => (x.payload.order as string[]).join())).size).toBe(3);
    const rounds = await listRounds(db, t.user.id, t.project.id, "order");
    expect(rounds[0]!.diversity).toMatchObject({ passed: true, metric: "POD 쌍 상대 순서 일치율" });
    expect(rounds[0]!.call_count).toBe(3);
    expect(t.model.requests[0]!.system).toContain("결과 언어: ko-KR");
  });

  it("copy: 정책 위반 후보는 수정 지시와 함께 다시 부르고, 이전 호출은 invalid로 기록(4.7)", async () => {
    let bad = true;
    const t = await setup((req) => {
      if (req.purpose === "generate.order") return orderAnswer(req);
      const i = strategyIndex(req);
      if (i === 1 && bad) return (bad = false), copyAnswer(1, { b: "최대 30% 결제일 할인" });
      return copyAnswer(i);
    });
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs(t.deps, RUN);
    let v = await t.view();
    await selectCandidate(db, t.actor, t.project.id, { stage: "order", variant_id: stageOf(v, "order").generation!.variants[0]!.id, reviewer: "검수", note: "선택" });
    await requestGenerate(db, t.actor, t.project.id, { stage: "copy" });
    await drainJobs(t.deps, RUN);
    v = await t.view();
    expect(stageOf(v, "copy").status).toBe("awaiting_selection");
    const retry = t.model.requests.find((r) => (r.attempt as { reason: string }).reason === "invalid")!;
    expect(retry.user).toContain("30%");
    const gen = stageOf(v, "copy").generation!;
    const calls = await db.select().from(schema.aiCalls).where(and(eq(schema.aiCalls.targetKind, "generation"), eq(schema.aiCalls.targetId, gen.id)));
    expect(calls).toHaveLength(4);
    expect(calls.filter((c) => c.outcome === "invalid")).toEqual([expect.objectContaining({ errorCode: "validation" })]);
  });

  it("3라운드 뒤에도 실패하면 job failed + '독립 후보/다양성 검증 실패' 메시지, 호출은 모두 기록", async () => {
    const t = await setup(() => ({ title: "", reason: "", order: [] }));
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs(t.deps, RUN);
    const v = await t.view();
    expect(v.job?.status).toBe("failed");
    expect(v.job?.error).toMatch(/^독립 후보\/다양성 검증 실패/);
    const calls = await db.select().from(schema.aiCalls).where(eq(schema.aiCalls.projectId, t.project.id));
    expect(calls.length).toBe(9);
  });

  it("재생성: 자리별 이전 후보·리뷰와 전체 reject 패턴, 자유 의견이 프롬프트로 들어감", async () => {
    const t = await setup((req) => orderAnswer(req));
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs(t.deps, RUN);
    const v = await t.view();
    const [a, b] = stageOf(v, "order").generation!.variants;
    await saveFeedback(db, t.actor, t.project.id, {
      stage: "order",
      reviewer: "김검수",
      items: [
        { variant_id: a!.id, verdict: "revise", change: "혜택을 더 앞으로" },
        { variant_id: b!.id, verdict: "reject", avoid: "고지를 중간에 두는 흐름" },
      ],
    });
    t.model.requests.length = 0;
    await requestGenerate(db, t.actor, t.project.id, { stage: "order", feedback: "전체적으로 짧게" });
    await drainJobs(t.deps, RUN);
    const first = t.model.requests.find((r) => strategyIndex(r) === 0)!.user;
    expect(first).toContain("[이 자리의 이전 후보]");
    expect(first).toContain("바꿀 점: 혜택을 더 앞으로");
    expect(first).toContain("고지를 중간에 두는 흐름");
    expect(first).toContain("전체적으로 짧게");
    const third = t.model.requests.find((r) => strategyIndex(r) === 2)!.user;
    expect(third).not.toContain("[검수자 리뷰]");
    expect(third).toContain("[모든 후보가 피할 패턴]");
    const rounds = await listRounds(db, t.user.id, t.project.id, "order");
    expect(rounds.map((r) => [r.round, r.current, r.used_previous_feedback, r.feedback_count])).toEqual([
      [2, true, true, 0],
      [1, false, false, 2],
    ]);
  });
});

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("실패해야 합니다");
    },
    (e) => e as AppError,
  );

describe("피드백(F-15)", () => {
  it("현재 라운드의 후보만, 1~3개, 하나라도 틀리면 전체를 저장하지 않음", async () => {
    const t = await setup((req) => orderAnswer(req));
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs(t.deps, RUN);
    const v = await t.view();
    const ids = stageOf(v, "order").generation!.variants.map((x) => x.id);
    const err = await errorOf(saveFeedback(db, t.actor, t.project.id, { stage: "order", reviewer: "a", items: [{ variant_id: ids[0], verdict: "keep" }, { variant_id: crypto.randomUUID(), verdict: "keep" }] }));
    expect(err.status).toBe(400);
    expect(await db.select().from(schema.feedback).where(eq(schema.feedback.projectId, t.project.id))).toHaveLength(0);
    expect(String((await errorOf(saveFeedback(db, t.actor, t.project.id, { stage: "order", reviewer: "", items: [{ variant_id: ids[0], verdict: "keep" }] }))).message)).toContain("검수자");
    await saveFeedback(db, t.actor, t.project.id, { stage: "order", reviewer: "a", items: [{ variant_id: ids[0], verdict: "keep", keep: "흐름" }] });
    expect((await listHistory(db, t.user.id, t.project.id))[0]!.event).toBe("feedback");
  });
});

describe("단계 안 편집(F-17)", () => {
  async function copyReady() {
    const t = await setup((req) => (req.purpose === "generate.order" ? orderAnswer(req) : copyAnswer(strategyIndex(req))));
    await requestGenerate(db, t.actor, t.project.id, { stage: "order" });
    await drainJobs(t.deps, RUN);
    let v = await t.view();
    await selectCandidate(db, t.actor, t.project.id, { stage: "order", variant_id: stageOf(v, "order").generation!.variants[0]!.id, reviewer: "검수", note: "선택" });
    await requestGenerate(db, t.actor, t.project.id, { stage: "copy" });
    await drainJobs(t.deps, RUN);
    v = await t.view();
    return { ...t, variants: stageOf(v, "copy").generation!.variants };
  }

  it("선택 안 된 후보 편집: 새 id로 같은 자리, 선택 유지, candidate_edited(이전 값 포함)", async () => {
    const t = await copyReady();
    const target = t.variants[1]!;
    const payload = { ...target.payload, slots: { ...(target.payload.slots as object), "pod_hero/0/headline": "더 넓은 화면을" } };
    const r = await editCandidate(db, t.actor, t.project.id, { stage: "copy", variant_id: target.id, payload });
    const v = await t.view();
    const now = stageOf(v, "copy").generation!.variants;
    expect(now[1]!.id).toBe(r.result.variantId);
    expect(now[1]!.id).not.toBe(target.id);
    expect(stageOf(v, "order").status).toBe("selected");
    const ev = (await listHistory(db, t.user.id, t.project.id))[0]!;
    expect(ev.event).toBe("candidate_edited");
    expect(ev.payload).toMatchObject({ from_variant_id: target.id });
  });

  it("선택된 후보 편집: 선택을 풀고(뒤 단계 보관)", async () => {
    const t = await copyReady();
    const target = t.variants[0]!;
    await selectCandidate(db, t.actor, t.project.id, { stage: "copy", variant_id: target.id, reviewer: "검수", note: "선택" });
    const payload = { ...target.payload, subject: "폴드8 혜택 모음" };
    await editCandidate(db, t.actor, t.project.id, { stage: "copy", variant_id: target.id, payload });
    const v = await t.view();
    expect(stageOf(v, "copy").selection).toBeNull();
    expect(stageOf(v, "copy").status).toBe("awaiting_selection");
  });

  it("사람이 고친 카피도 같은 정책 검사, 읽기 전용 슬롯과 다른 후보와 같은 내용은 거부", async () => {
    const t = await copyReady();
    const target = t.variants[0]!;
    const slots = target.payload.slots as Record<string, string>;
    const bad = await errorOf(editCandidate(db, t.actor, t.project.id, { stage: "copy", variant_id: target.id, payload: { ...target.payload, slots: { ...slots, "pod_hero/0/body": "최대 50% 할인" } } }));
    expect(bad.message).toContain("50%");
    const ro = await errorOf(editCandidate(db, t.actor, t.project.id, { stage: "copy", variant_id: target.id, payload: { ...target.payload, slots: { ...slots, "pod_legal/0/legal": "바꿈" } } }));
    expect(ro.message).toContain("읽기 전용");
    const dup = await errorOf(editCandidate(db, t.actor, t.project.id, { stage: "copy", variant_id: target.id, payload: t.variants[1]!.payload }));
    expect(dup.message).toContain("다른 후보와 내용이 같습니다");
  });

  it("AI 수정 제안: 1회 호출, 저장하지 않고 결과만, 호출은 기록. 제공자 없으면 503", async () => {
    const t = await copyReady();
    const target = t.variants[2]!;
    const model = new ScriptedModel(() => copyAnswer(2, { s: "폴드8 혜택을 지금 보세요" }));
    const r = await suggestCandidate(db, model, t.actor, t.project.id, { stage: "copy", variant_id: target.id, instruction: "제목을 더 부드럽게" });
    expect(r.payload.subject).toBe("폴드8 혜택을 지금 보세요");
    expect(model.requests[0]!.user).toContain("제목을 더 부드럽게");
    const v = await t.view();
    expect(stageOf(v, "copy").generation!.variants[2]!.id).toBe(target.id);
    const calls = await db.select().from(schema.aiCalls).where(and(eq(schema.aiCalls.projectId, t.project.id), eq(schema.aiCalls.purpose, "suggest.copy")));
    expect(calls).toHaveLength(1);
    expect((await errorOf(suggestCandidate(db, null, t.actor, t.project.id, { stage: "copy", variant_id: target.id, instruction: "x" }))).status).toBe(503);
    const limited = new ScriptedModel(() => new ProviderError("rate_limited", "한도", []));
    expect((await errorOf(suggestCandidate(db, limited, t.actor, t.project.id, { stage: "copy", variant_id: target.id, instruction: "x" }))).status).toBe(429);
  });
});
