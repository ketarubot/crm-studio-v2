import { useEffect, useState, type ReactNode } from "react";
import { local } from "../store";

/** 단계별 가이드(F-37). 처음 방문할 때만 펼치고, 접은·편 상태는 브라우저에 기억합니다(실패해도 동작). */
export function StageGuide({ stage, human, ai, note }: { stage: string; human: ReactNode; ai: ReactNode; note?: ReactNode }) {
  // 처음 방문한 단계만 펼쳐 보여 주고, 다음 방문부터는 접어 둡니다(직접 연 상태는 기억).
  const [open, setOpen] = useState(() => local.guideState(stage) !== "closed");
  useEffect(() => {
    if (local.guideState(stage) === "first") local.setGuideCollapsed(stage, true);
  }, [stage]);
  return (
    <details
      className="guide"
      open={open}
      onToggle={(e) => {
        const next = (e.target as HTMLDetailsElement).open;
        // 처음 그릴 때 브라우저가 보내는 toggle(상태 변화 없음)은 사용자 동작이 아니므로 기록하지 않습니다.
        if (next === open) return;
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
