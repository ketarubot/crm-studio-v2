import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

interface Toast {
  id: number;
  kind: "info" | "error";
  text: string;
}
const Ctx = createContext<{ info: (t: string) => void; error: (t: string) => void }>({ info: () => {}, error: () => {} });
export const useToast = () => useContext(Ctx);

let seq = 0;
/** 일반 알림은 6초 뒤 사라지고, 오류 알림은 직접 닫을 때까지 남습니다(F-39). */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const close = (id: number) => setToasts((ts) => ts.filter((t) => t.id !== id));
  const info = useCallback((text: string) => {
    const id = ++seq;
    setToasts((ts) => [...ts, { id, kind: "info", text }]);
    setTimeout(() => close(id), 6000);
  }, []);
  const error = useCallback((text: string) => setToasts((ts) => [...ts, { id: ++seq, kind: "error", text }]), []);
  return (
    <Ctx.Provider value={{ info, error }}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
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
        ))}
      </div>
    </Ctx.Provider>
  );
}
