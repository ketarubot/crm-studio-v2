import type { ProjectView } from "./types";

export type StepKey = "setup" | "pods" | "features" | "order" | "copy" | "image" | "assembly" | "translation" | "final";
export type StepState = "done" | "open" | "attention" | "disabled";

export interface Step {
  key: StepKey;
  label: string;
  state: StepState;
  note?: string;
}

const LOCKED_NOTE = "이전 단계에서 먼저 하나를 선택하세요.";

/** 사이드바 단계 목록(F-36). 판정은 서버가 계산한 stages를 그대로 씁니다. */
export function buildSteps(p: ProjectView): Step[] {
  const st = (k: "order" | "copy" | "image") => p.stages.find((s) => s.stage === k)!;
  const gen = (k: "order" | "copy" | "image"): Step => {
    const s = st(k);
    const label = { order: "순서", copy: "카피", image: "이미지" }[k];
    if (s.status === "selected" || s.status === "skipped") return { key: k, label, state: "done", ...(s.status === "skipped" ? { note: "고를 순서가 하나뿐이라 건너뜀" } : {}) };
    if (s.status === "locked") return { key: k, label, state: "disabled", note: LOCKED_NOTE };
    if (["failed", "waiting_retry", "expired"].includes(s.status)) return { key: k, label, state: "attention", note: s.message ?? undefined };
    return { key: k, label, state: "open" };
  };
  const imageDone = st("image").status === "selected";
  const post = p.post_stages;
  const locked = (key: StepKey, label: string): Step => ({ key, label, state: "disabled", note: LOCKED_NOTE });
  const assembly = (): Step => {
    if (!imageDone) return locked("assembly", "조립");
    if (post.assembly.policy_issues > 0) return { key: "assembly", label: "조립", state: "attention", note: `카피 정책 위반 ${post.assembly.policy_issues}건` };
    return { key: "assembly", label: "조립", state: post.assembly.exists ? "done" : "open" };
  };
  const translation = (): Step => {
    if (!imageDone) return locked("translation", "번역");
    const trs = post.translations;
    const stale = trs.filter((t) => t.stale).map((t) => t.locale);
    if (stale.length) return { key: "translation", label: "번역", state: "attention", note: `원문이 바뀜: ${stale.join(", ")}` };
    const issues = trs.reduce((n, t) => n + (t.confirmed ? 0 : t.unresolved), 0);
    if (issues) return { key: "translation", label: "번역", state: "attention", note: `남은 번역 문제 ${issues}건` };
    if (trs.length && trs.every((t) => t.confirmed)) return { key: "translation", label: "번역", state: "done" };
    const left = trs.filter((t) => !t.confirmed).length;
    return { key: "translation", label: "번역", state: "open", ...(left ? { note: `확인할 언어 ${left}개` } : {}) };
  };
  const final = (): Step => {
    if (!imageDone) return locked("final", "최종 승인");
    return post.final.approved ? { key: "final", label: "최종 승인", state: "done" } : { key: "final", label: "최종 승인", state: "open" };
  };
  const setupDone = p.products.length > 0 && p.products.every((x) => x.name.trim()) && !!p.brief.goal?.trim();
  const steps: Step[] = [
    { key: "setup", label: "설정·자료", state: setupDone ? "done" : "open" },
    { key: "pods", label: "POD 구조", state: p.pod_version > 0 ? "done" : "open" },
    p.products_needing_features.length === 0
      ? { key: "features", label: "제품 특징", state: "done", note: "이미지에 연결된 제품이 없음" }
      : p.image_gate.length === 0
        ? { key: "features", label: "제품 특징", state: "done" }
        : { key: "features", label: "제품 특징", state: "open" },
    gen("order"),
    gen("copy"),
    gen("image"),
    assembly(),
  ];
  if (p.settings.target_locales.length) steps.push(translation());
  steps.push(final());
  return steps;
}

/** 열었을 때 갈 단계(F-05): 작업 중이면 그 단계, 아니면 처음으로 끝나지 않은 단계 */
export function startStep(p: ProjectView): StepKey {
  if (p.job && ["queued", "running", "waiting_retry", "failed"].includes(p.job.status) && p.job.stage) return p.job.stage as StepKey;
  return buildSteps(p).find((s) => s.state !== "done")?.key ?? "final";
}
