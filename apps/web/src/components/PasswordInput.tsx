import { useRef, useState, type InputHTMLAttributes } from "react";

/**
 * 비밀번호 입력 + 보기/숨기기 버튼(눈 아이콘). 칸마다 따로 동작합니다.
 * 버튼을 눌러도 입력 포커스와 커서 위치를 유지합니다.
 */
export function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const [shown, setShown] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const toggle = () => {
    const el = ref.current;
    const start = el?.selectionStart ?? null;
    const end = el?.selectionEnd ?? null;
    setShown((v) => !v);
    // type이 바뀐 뒤 커서를 되돌립니다.
    requestAnimationFrame(() => {
      if (el && document.activeElement === el && start !== null && end !== null) el.setSelectionRange(start, end);
    });
  };
  return (
    <div className="password-input">
      <input {...props} ref={ref} type={shown ? "text" : "password"} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      <button
        type="button"
        className="password-toggle"
        aria-label={shown ? "비밀번호 숨기기" : "비밀번호 보기"}
        aria-pressed={shown}
        title={shown ? "비밀번호 숨기기" : "비밀번호 보기"}
        // 입력란에서 포커스를 뺏지 않도록(커서 유지)
        onMouseDown={(e) => e.preventDefault()}
        onClick={toggle}
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.8" />
          {shown && <path d="M4 20 20 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
        </svg>
      </button>
    </div>
  );
}
