import { Link } from "@tanstack/react-router";
import type { Step, StepKey } from "../steps";

/** 진행 표시 기호. 현재 단계는 인쇄 교정의 맞춤표(registration mark) 모양입니다. */
function Mark({ state, current }: { state: Step["state"]; current: boolean }) {
  if (current)
    return (
      <svg className="mark mark-current" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="6" fill="none" strokeWidth="1.6" />
        <path d="M10 1v18M1 10h18" strokeWidth="1.2" />
      </svg>
    );
  if (state === "done")
    return (
      <svg className="mark mark-done" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7" />
        <path d="M6.6 10.2l2.3 2.3 4.6-4.8" fill="none" strokeWidth="1.8" />
      </svg>
    );
  if (state === "attention")
    return (
      <svg className="mark mark-attention" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="6.5" fill="none" strokeWidth="2" />
        <path d="M10 6.5v4.2M10 13.2v.4" strokeWidth="1.8" />
      </svg>
    );
  return (
    <svg className={`mark ${state === "disabled" ? "mark-disabled" : "mark-open"}`} viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="6.5" fill="none" strokeWidth="1.4" strokeDasharray={state === "disabled" ? "2.2 2" : undefined} />
    </svg>
  );
}

function StepList({ projectId, steps, current }: { projectId: string; steps: Step[]; current: StepKey }) {
  return (
    <ol className="rail-list">
      {steps.map((s, i) => {
        const isCurrent = s.key === current;
        const body = (
          <>
            <Mark state={s.state} current={isCurrent} />
            <span className="rail-label">
              <span className="rail-num">{i + 1}</span>
              {s.label}
              {s.state === "done" && <span className="sr-only"> (완료)</span>}
            </span>
            {s.note && <span className="rail-note">{s.note}</span>}
          </>
        );
        return (
          <li key={s.key} className={`rail-item rail-${s.state}${isCurrent ? " rail-current" : ""}`}>
            {s.state === "disabled" && !isCurrent ? (
              <span className="rail-link" aria-disabled="true" title={s.note}>
                {body}
              </span>
            ) : (
              <Link to="/p/$id/$step" params={{ id: projectId, step: s.key }} className="rail-link" aria-current={isCurrent ? "step" : undefined}>
                {body}
              </Link>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** 넓은 화면: 사이드바 / 좁은 화면: 접히는 "단계 n/N" (가로 스크롤 영역을 만들지 않음) */
export function StageRail({ projectId, steps, current }: { projectId: string; steps: Step[]; current: StepKey }) {
  const idx = steps.findIndex((s) => s.key === current);
  return (
    <nav className="rail" aria-label="단계">
      <div className="rail-wide">
        <StepList projectId={projectId} steps={steps} current={current} />
      </div>
      <details className="rail-narrow">
        <summary>
          단계 {idx + 1}/{steps.length}: {steps[idx]?.label}
        </summary>
        <StepList projectId={projectId} steps={steps} current={current} />
      </details>
    </nav>
  );
}
