import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

interface Toast {
  id: number;
  kind: "info" | "error";
  text: string;
}
export interface SessionError {
  id: number;
  at: string;
  text: string;
  path: string;
}
const Ctx = createContext<{ info: (t: string) => void; error: (t: string) => void; sessionErrors: SessionError[] }>({ info: () => {}, error: () => {}, sessionErrors: [] });
export const useToast = () => useContext(Ctx);

let seq = 0;
/** 일반 알림은 6초 뒤 사라지고, 오류 알림은 직접 닫을 때까지 남습니다(F-39). */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // 이번 세션의 요청 오류(F-39 "오류 기록"에 저장된 작업 실패와 함께 보여 줌). 새로 고치면 사라집니다.
  const [sessionErrors, setSessionErrors] = useState<SessionError[]>([]);
  const close = (id: number) => setToasts((ts) => ts.filter((t) => t.id !== id));
  const info = useCallback((text: string) => {
    const id = ++seq;
    setToasts((ts) => [...ts, { id, kind: "info", text }]);
    setTimeout(() => close(id), 6000);
  }, []);
  const error = useCallback((text: string) => {
    const id = ++seq;
    setToasts((ts) => [...ts, { id, kind: "error", text }]);
    setSessionErrors((es) => [{ id, at: new Date().toISOString(), text, path: window.location.pathname }, ...es].slice(0, 100));
  }, []);
  return (
    <Ctx.Provider value={{ info, error, sessionErrors }}>
      {children}
      {/* 일반 알림은 polite(status), 오류는 즉시 읽히는 alert 영역. 두 영역은 늘 있어야 화면 낭독기가 변화를 알립니다. */}
      <div className="toasts">
        <div className="toast-region" role="alert">
          {toasts.filter((t) => t.kind === "error").map(renderToast)}
        </div>
        <div className="toast-region" role="status" aria-live="polite">
          {toasts.filter((t) => t.kind === "info").map(renderToast)}
        </div>
      </div>
    </Ctx.Provider>
  );

  function renderToast(t: Toast) {
    return (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            <p>{t.text}</p>
            {t.kind === "error" && (
              <div className="toast-actions">
                <button type="button" className="btn-text" onClick={() => void navigator.clipboard?.writeText(t.text)}>
                  복사
                </button>
                <button type="button" className="btn-text" onClick={() => close(t.id)}>
                  닫기
                </button>
              </div>
            )}
          </div>
    );
  }
}
