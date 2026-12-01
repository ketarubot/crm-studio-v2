import { useId, useRef, useState, type ReactNode } from "react";
import type { FieldHelp } from "@crm/domain";

/**
 * 입력 안내(R-06): 라벨 + 입력 + 항상 보이는 한 줄 규칙(help). 이유·배경 설명(more)은 "자세히"를 눌러야 보입니다.
 * placeholder에는 실제 예시. 긴 입력란은 "예시로 채우기" 버튼을 둡니다.
 * status: 즉시 검사 결과를 시맨틱 컬러로(ok 초록, error 빨강). error 문구가 있으면 error가 우선합니다.
 */
export function Field({
  help,
  error,
  status,
  children,
  onFillExample,
  required,
  after,
}: {
  help: FieldHelp;
  error?: string | null;
  status?: "ok" | "error" | null;
  required?: boolean;
  onFillExample?: (example: string) => void;
  /** 도움말 줄 아래에 붙일 내용(규칙 체크 목록 등) */
  after?: ReactNode;
  children: (props: { id: string; "aria-describedby": string; "aria-invalid"?: boolean; placeholder?: string }) => ReactNode;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  const [more, setMore] = useState(false);
  const state = error ? "error" : (status ?? null);
  return (
    <div className={`field${state ? ` field-${state}` : ""}`}>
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
      {children({ id, "aria-describedby": helpId, ...(state === "error" ? { "aria-invalid": true } : {}), ...(help.placeholder ? { placeholder: help.placeholder } : {}) })}
      <p className="field-help" id={helpId}>
        {error ? <span className="field-error-text">{error} </span> : null}
        {help.help}
        {help.more && (
          <>
            {" "}
            <button type="button" className="help-more" aria-expanded={more} aria-controls={`${id}-more`} onClick={() => setMore((v) => !v)}>
              {more ? "접기" : "자세히"}
            </button>
          </>
        )}
      </p>
      {help.more && more && (
        <p className="field-help field-more" id={`${id}-more`}>
          {help.more}
        </p>
      )}
      {after}
    </div>
  );
}

/** 직접 그리는 선택지(라디오·체크박스 묶음)용 한 줄 규칙 + 자세히. Field와 같은 모양입니다. */
export function HelpLine({ help }: { help: FieldHelp }) {
  const id = useId();
  const [more, setMore] = useState(false);
  return (
    <>
      <p className="field-help">
        {help.help}
        {help.more && (
          <>
            {" "}
            <button type="button" className="help-more" aria-expanded={more} aria-controls={id} onClick={() => setMore((v) => !v)}>
              {more ? "접기" : "자세히"}
            </button>
          </>
        )}
      </p>
      {help.more && more && (
        <p className="field-help field-more" id={id}>
          {help.more}
        </p>
      )}
    </>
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
