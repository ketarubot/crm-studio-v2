import { useId, useRef, useState, type ReactNode } from "react";
import type { FieldHelp } from "@crm/domain";

/**
 * 입력 안내(R-06): 라벨 + 입력 + 항상 보이는 도움말. placeholder에는 실제 예시.
 * 긴 입력란은 "예시로 채우기" 버튼을 둡니다.
 */
export function Field({
  help,
  error,
  children,
  onFillExample,
  required,
}: {
  help: FieldHelp;
  error?: string | null;
  required?: boolean;
  onFillExample?: (example: string) => void;
  children: (props: { id: string; "aria-describedby": string; "aria-invalid"?: boolean; placeholder?: string }) => ReactNode;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  return (
    <div className={`field${error ? " field-error" : ""}`}>
      <div className="field-head">
        <label htmlFor={id}>
          {help.label}
          {required && <span className="req"> (필수)</span>}
        </label>
        {help.example && onFillExample && (
          <button type="button" className="btn-text" onClick={() => onFillExample(help.example!)}>
            예시로 채우기
          </button>
        )}
      </div>
      {children({ id, "aria-describedby": helpId, ...(error ? { "aria-invalid": true } : {}), ...(help.placeholder ? { placeholder: help.placeholder } : {}) })}
      <p className="field-help" id={helpId}>
        {error ? <span className="field-error-text">{error} </span> : null}
        {help.help}
      </p>
    </div>
  );
}

/**
 * 필수 입력 검사: 비어 있으면 그 칸에 오류를 표시하고 포커스를 옮깁니다(알림 대신 칸 옆에서 알려 줌).
 * <Field error={r.error}>{(f) => <input {...f} ref={r.ref} onChange={(e) => (r.clear(), ...)} />}</Field>
 */
export function useRequired<T extends HTMLInputElement | HTMLTextAreaElement = HTMLInputElement>(message: string) {
  const ref = useRef<T>(null);
  const [error, setError] = useState<string | null>(null);
  return {
    ref,
    error,
    clear: () => setError(null),
    check: (value: string): boolean => {
      if (value.trim()) {
        setError(null);
        return true;
      }
      setError(message);
      ref.current?.focus();
      return false;
    },
  };
}
