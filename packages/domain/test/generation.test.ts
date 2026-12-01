import { describe, expect, it } from "vitest";
import { CandidateLoopError, PodTemplateSchema, buildCandidatePrompt, flattenSlots, runCandidateLoop, validateCandidate, type GenContext, type LoopCall } from "../src/index.js";

const pods = [
  PodTemplateSchema.parse({
    id: "pod_hero",
    label: "히어로",
    type: "hero",
    products: ["p1"],
    image_slots: [{ id: "main", aspect_ratio: "4:3", purpose: "product" }],
    copy_slots: [
      { id: "headline", role: "headline", source_text: "펼치면 더 큰 화면으로 즐기는 영상" },
      { id: "body", role: "body", source_text: "최대 10% 결제일 할인 혜택을 받으세요" },
      { id: "legal", role: "legal", source_text: "조기 종료될 수 있습니다." },
    ],
  }),
];
const ctx = (stage: GenContext["stage"]): GenContext => ({
  stage,
  locale: "ko-KR",
  pods,
  slots: flattenSlots(pods, "ko-KR"),
  products: [{ key: "p1", name: "갤럭시 Z 폴드8", category: "foldable_phone" }],
  brief: { persona: "gaming", intensity: "medium", goal: "제품 구매" },
  selected: {},
});

const COPIES = [
  { h: "펼치면 화면이 커져요", b: "결제일 최대 10% 할인" },
  { h: "더 큰 화면, 원하나요?", b: "카드로 내면 10% 덜 냅니다" },
  { h: "지하철이 영화관으로", b: "결제일 혜택 최대 10%" },
];
const copyRaw = (i: number, override: Partial<{ h: string; b: string; reason: string }> = {}) => ({
  title: `${i + 1}안`,
  reason: override.reason ?? "페르소나 관심사 반영",
  subject: `폴드8 혜택 안내 ${["가", "나", "다"][i]}`,
  slots: [
    { slot_key: "pod_hero/0/headline", text: override.h ?? COPIES[i]!.h },
    { slot_key: "pod_hero/0/body", text: override.b ?? COPIES[i]!.b },
  ],
});

describe("후보 검증", () => {
  it("copy: legal 슬롯은 생성 대상이 아니고, 원문 슬롯이 비면 거부", () => {
    const ok = validateCandidate({ title: "t", reason: "r", strategy: "s", payload: { subject: "폴드8 혜택", slots: { "pod_hero/0/headline": "펼치면 화면이 커져요", "pod_hero/0/body": "결제일 최대 10% 할인" } } }, ctx("copy"));
    expect(ok).toEqual([]);
    const missing = validateCandidate({ title: "t", reason: "r", strategy: "s", payload: { subject: "폴드8", slots: { "pod_hero/0/headline": "제목" } } }, ctx("copy"));
    expect(missing[0]).toContain("pod_hero/0/body");
  });
  it("image: 카테고리 장면 템플릿과 프롬프트 정책", () => {
    const bad = validateCandidate({ title: "t", reason: "r", strategy: "s", payload: { slots: { "pod_hero/0/main": { prompt: "phone with logo", scene_spec: { template: "product_view" } } } } }, ctx("image"));
    expect(bad.join()).toContain("main_view");
    expect(bad.join()).toContain("logo");
  });
  it("프롬프트에는 전략·리뷰·수정 지시가 순서대로 들어감", () => {
    const p = buildCandidatePrompt(ctx("copy"), 1, { feedback: { previous: { a: 1 }, verdict: "revise", change: "더 짧게" }, rejectPatterns: ["과장"], reviewerFeedback: "숫자 강조", fixes: ["길이 초과"] });
    const order = ["[전략] 질문으로 시작", "[이 자리의 이전 후보]", "[검수자 리뷰]", "[모든 후보가 피할 패턴]", "[reviewer_feedback]", "[검증 수정 지시]"].map((k) => p.user.indexOf(k));
    expect(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1]!))).toBe(true);
    expect(p.system).toContain("결과 언어: ko-KR");
    expect(p.system).toContain("금지 문구");
  });
});

describe("독립 전략 후보 생성 루프(F-11)", () => {
  it("한 번에 통과하면 후보 수만큼만 호출", async () => {
    const calls: LoopCall[] = [];
    const r = await runCandidateLoop(ctx("copy"), 3, () => ({}), async (c) => (calls.push(c), copyRaw(c.index)));
    expect(calls).toHaveLength(3);
    expect(r.rounds).toBe(1);
    expect(r.candidates.map((c) => c.strategy)).toEqual(["간결한 편집 문체", "질문으로 시작", "순간을 그리는 문체"]);
    expect(r.diversity.passed).toBe(true);
  });
  it("검증 실패 후보만 수정 지시와 함께 다시 호출", async () => {
    const calls: LoopCall[] = [];
    let first = true;
    const r = await runCandidateLoop(ctx("copy"), 3, () => ({}), async (c) => {
      calls.push(c);
      if (c.index === 1 && first) return (first = false), copyRaw(1, { b: "최대 20% 할인" });
      return copyRaw(c.index);
    });
    expect(calls.map((c) => [c.index, c.reason])).toEqual([[0, "initial"], [1, "initial"], [2, "initial"], [1, "invalid"]]);
    expect(calls[3]!.prompt.user).toContain("20%");
    expect(r.rounds).toBe(2);
  });
  it("중복이면 나중 후보만 다시", async () => {
    const calls: LoopCall[] = [];
    let dup = true;
    await runCandidateLoop(ctx("copy"), 3, () => ({}), async (c) => {
      calls.push(c);
      if (c.index === 2 && dup) return (dup = false), copyRaw(0);
      return copyRaw(c.index);
    });
    expect(calls.at(-1)).toMatchObject({ index: 2, reason: "duplicate" });
  });
  it("다양성 초과면 초과 쌍에 가장 많이 나온 후보 1개만 다시", async () => {
    const calls: LoopCall[] = [];
    let similar = true;
    await runCandidateLoop(ctx("copy"), 3, () => ({}), async (c) => {
      calls.push(c);
      if (c.index === 1 && similar) return (similar = false), copyRaw(1, { h: "펼치면 화면이 커져요!", b: "결제일 최대 10% 할인 받기" });
      return copyRaw(c.index);
    });
    expect(calls.at(-1)).toMatchObject({ index: 1, reason: "diversity" });
    expect(calls.at(-1)!.prompt.user).toContain("너무 비슷합니다");
  });
  it("3라운드 뒤에도 실패하면 '독립 후보/다양성 검증 실패'", async () => {
    const run = runCandidateLoop(ctx("copy"), 3, () => ({}), async (c) => copyRaw(c.index, { reason: "" }));
    await expect(run).rejects.toBeInstanceOf(CandidateLoopError);
    await expect(runCandidateLoop(ctx("copy"), 3, () => ({}), async (c) => copyRaw(c.index, { reason: "" }))).rejects.toThrow(/^독립 후보\/다양성 검증 실패: 1안 제안 이유가 비어 있습니다/);
  });
});

describe("출력 스키마: 슬롯마다 필수 속성(빠뜨림 방지)", async () => {
  const { outputSchemaFor, outputKey, parseCandidate } = await import("../src/index.js");
  type Schema = { required: string[]; properties: Record<string, { required?: string[]; properties?: Record<string, unknown>; additionalProperties?: boolean }> };

  it("카피: 생성 대상 슬롯(원문 있음, spec·legal 제외)만 모두 필수", () => {
    const sch = outputSchemaFor("copy", ctx("copy").slots) as unknown as Schema;
    expect(sch.required).toEqual(["title", "reason", "subject", "slots"]);
    expect(sch.properties.slots!.required).toEqual(["pod_hero__0__headline", "pod_hero__0__body"]);
    expect(sch.properties.slots!.additionalProperties).toBe(false);
  });

  it("이미지: 모든 이미지 슬롯이 필수이고 각각 prompt·template·composition", () => {
    const sch = outputSchemaFor("image", ctx("image").slots) as unknown as Schema;
    expect(sch.properties.slots!.required).toEqual(["pod_hero__0__main"]);
  });

  it("출력 키 객체를 원래 슬롯 주소로 되돌리고, 예전 배열 형식도 읽는다", () => {
    const slots = ctx("copy").slots;
    const fromObj = parseCandidate("copy", 0, { title: "1안", reason: "r", subject: "s", slots: { [outputKey("pod_hero/0/headline")]: "가", [outputKey("pod_hero/0/body")]: "나" } }, slots);
    expect("payload" in fromObj && fromObj.payload.slots).toEqual({ "pod_hero/0/headline": "가", "pod_hero/0/body": "나" });
    const fromArr = parseCandidate("copy", 0, copyRaw(0), slots);
    expect("payload" in fromArr && Object.keys(fromArr.payload.slots as object)).toEqual(["pod_hero/0/headline", "pod_hero/0/body"]);
    const img = parseCandidate("image", 0, { title: "1안", reason: "r", slots: { pod_hero__0__main: { prompt: "p", template: "t", composition: "c" } } }, ctx("image").slots);
    expect("payload" in img && img.payload.slots).toEqual({ "pod_hero/0/main": { prompt: "p", scene_spec: { template: "t", composition: "c" } } });
  });

  it("프롬프트가 출력 키와 '빠짐없이' 규칙을 알려 준다", () => {
    const p = buildCandidatePrompt(ctx("copy"), 0, { fixes: ["후보 1과(와) 내용이 같습니다."] });
    expect(p.user).toContain("출력 키 pod_hero__0__headline");
    expect(p.system).toContain("하나도 빠짐없이");
    expect(p.user).toContain("모든 슬롯을 빠짐없이 다시 씁니다");
  });
});

describe("후보 루프: 원문 베끼기·중복 처리", async () => {
  const { sourceCopyProblem } = await import("../src/index.js");
  it("생성 대상 슬롯의 절반 이상이 원문 그대로면 다시 쓰게 한다(루프 전용)", () => {
    const c = { title: "1안", reason: "r", strategy: "s", payload: { subject: "제목", slots: { "pod_hero/0/headline": "펼치면  더 큰 화면으로 즐기는 영상", "pod_hero/0/body": "결제일 최대 10% 할인" } } };
    expect(sourceCopyProblem(c, ctx("copy"))).toContain("원문을 그대로 옮긴 슬롯이 많습니다(1/2)");
    const ok = { ...c, payload: { subject: "제목", slots: { "pod_hero/0/headline": "더 큰 화면으로 영상을", "pod_hero/0/body": "결제일 최대 10% 할인" } } };
    expect(sourceCopyProblem(ok, ctx("copy"))).toBeNull();
    // 사람이 고친 후보 검증(validateCandidate)에는 이 검사가 없음
    expect(validateCandidate(c as never, ctx("copy")).join(" ")).not.toContain("원문을 그대로");
  });

  it("세 후보가 같으면 중복 둘을 한 라운드에 함께 다시 만든다", async () => {
    const calls: LoopCall[] = [];
    const res = await runCandidateLoop(ctx("copy"), 3, () => ({}), async (c) => {
      calls.push(c);
      return c.round === 1 ? copyRaw(0) : copyRaw(c.index);
    });
    expect(res.candidates).toHaveLength(3);
    const round2 = calls.filter((c) => c.round === 2);
    expect(round2.map((c) => [c.index, c.reason])).toEqual([
      [1, "duplicate"],
      [2, "duplicate"],
    ]);
  });
});
