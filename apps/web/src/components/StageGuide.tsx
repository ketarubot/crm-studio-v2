import { useState, type ReactNode } from "react";
import { local } from "../store";

/** 단계별 가이드(F-37). 접은 상태는 브라우저에 기억합니다(실패해도 동작). */
export function StageGuide({ stage, human, ai, note }: { stage: string; human: ReactNode; ai: ReactNode; note?: ReactNode }) {
  const [open, setOpen] = useState(() => !local.guideCollapsed(stage));
  return (
    <details
      className="guide"
      open={open}
      onToggle={(e) => {
        const next = (e.target as HTMLDetailsElement).open;
        setOpen(next);
        local.setGuideCollapsed(stage, !next);
      }}
    >
      <summary>이 단계에서 할 일</summary>
      <dl className="guide-body">
        <dt>사람이 할 일</dt>
        <dd>{human}</dd>
        <dt>AI가 하는 일</dt>
        <dd>{ai}</dd>
        {note && (
          <>
            <dt>참고</dt>
            <dd>{note}</dd>
          </>
        )}
      </dl>
    </details>
  );
}
