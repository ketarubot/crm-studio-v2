import { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { Step, StepKey } from "./steps";

/** 입력 중이거나 대화상자가 열려 있거나 조합키를 누른 경우에는 단축키를 쓰지 않습니다. */
function ignore(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return true;
  const t = e.target as HTMLElement | null;
  if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return true;
  return !!document.querySelector("dialog[open]");
}

/** 도움말에 보여 줄 단축키 목록(구현과 한 곳에서 관리) */
export const SHORTCUTS: [string, string][] = [
  ["[ / ]", "이전 / 다음 단계로 이동(잠긴 단계는 건너뜀)"],
  ["1 / 2 / 3", "후보 단계에서 1안 / 2안 / 3안으로 이동"],
  ["?", "도움말 열기"],
];

/** 어디서나: ? → 도움말 */
export function useGlobalShortcuts() {
  const navigate = useNavigate();
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (ignore(e) || e.key !== "?") return;
      e.preventDefault();
      void navigate({ to: "/help" });
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [navigate]);
}

/** 프로젝트 단계 화면: [ ] 단계 이동, 1~3 후보로 포커스 이동 */
export function useStepShortcuts(projectId: string, steps: Step[] | null, current: StepKey) {
  const navigate = useNavigate();
  useEffect(() => {
    if (!steps) return;
    const on = (e: KeyboardEvent) => {
      if (ignore(e)) return;
      if (e.key === "[" || e.key === "]") {
        const open = steps.filter((s) => s.state !== "disabled" || s.key === current);
        const i = open.findIndex((s) => s.key === current);
        const next = open[i + (e.key === "]" ? 1 : -1)];
        if (!next) return;
        e.preventDefault();
        void navigate({ to: "/p/$id/$step", params: { id: projectId, step: next.key } });
        return;
      }
      if (["1", "2", "3"].includes(e.key)) {
        const card = document.querySelectorAll<HTMLElement>("article.candidate")[Number(e.key) - 1];
        if (!card) return;
        e.preventDefault();
        card.focus();
        card.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [navigate, projectId, steps, current]);
}
