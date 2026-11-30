import { Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { local } from "../store";
import { useDirty } from "../dirty";
import { useToast } from "./Toasts";

export function AppHeader({ nickname, projectRunning }: { nickname: string; projectRunning?: boolean }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const { dirty } = useDirty();
  return (
    <header className="app-header">
      <Link to="/projects" className="brand">
        CRM Variation Studio
      </Link>
      <p className="save-state" role="status">
        {dirty ? "저장하지 않은 변경이 있습니다" : "모든 변경이 저장되었습니다"}
      </p>
      <nav className="header-nav" aria-label="계정">
        <Link to="/projects">프로젝트 기록</Link>
        <Link to="/reports">리포트</Link>
        <button
          type="button"
          className="btn-text"
          onClick={() => {
            if (projectRunning) return toast.error("AI 작업이 진행 중이라 새 프로젝트를 만들 수 없습니다. 작업이 끝난 뒤 다시 시도하세요.");
            void navigate({ to: "/new" });
          }}
        >
          새 프로젝트
        </button>
        <span className="who">{nickname}</span>
        <button
          type="button"
          className="btn-text"
          onClick={async () => {
            await api.post("/auth/logout").catch(() => undefined);
            local.clearOnLogout();
            qc.clear();
            void navigate({ to: "/login" });
          }}
        >
          로그아웃
        </button>
      </nav>
    </header>
  );
}

export function AppFooter() {
  return <footer className="app-footer">과제용 프로토타입입니다. 실제 발송 기능은 없으며, 예제의 제품 정보와 수치는 가상입니다.</footer>;
}
