import { useState } from "react";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FIELD_HELP, passwordChecks, validateNickname, validatePassword } from "@crm/domain";
import { api, ApiError } from "../api";
import { Field } from "../components/Field";
import { PasswordInput } from "../components/PasswordInput";
import { AppFooter } from "../components/AppHeader";

export function LoginPage() {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [nickState, setNickState] = useState<{ ok: boolean; text: string } | null>(null);
  // 비밀번호 칸을 한 번 벗어났거나 제출을 시도한 뒤부터 미충족 규칙을 빨강으로 보여 줍니다(타이핑 중에는 회색).
  const [pwTouched, setPwTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  // 이미 로그인한 상태로 로그인 화면에 오면 첫 화면으로 보냄
  const me = useQuery({ queryKey: ["me"], queryFn: () => api.get<{ user: unknown }>("/auth/me").then((r) => r.user), retry: false });
  const qc = useQueryClient();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode === "signup") {
      setPwTouched(true);
      const v = validateNickname(identifier) ?? validatePassword(password) ?? (password !== confirm ? "비밀번호 확인이 일치하지 않습니다." : null);
      if (v) return setError(v);
    }
    setBusy(true);
    try {
      if (mode === "signup") await api.post("/auth/signup", { nickname: identifier, password });
      else await api.post("/auth/login", { identifier, password });
      await qc.invalidateQueries();
      void navigate({ to: "/" });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "요청을 처리하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };

  const checkNickname = async () => {
    const v = validateNickname(identifier);
    if (v) return setNickState({ ok: false, text: v });
    const r = await api.post<{ available: boolean }>("/auth/check-nickname", { nickname: identifier }).catch(() => null);
    setNickState(
      r ? (r.available ? { ok: true, text: "사용할 수 있는 닉네임입니다." } : { ok: false, text: "이미 사용 중인 닉네임입니다." }) : { ok: false, text: "확인하지 못했습니다. 다시 시도하세요." },
    );
  };

  const signup = mode === "signup";
  const checks = passwordChecks(password);
  const pwOk = checks.every((c) => c.ok);
  const pwStatus = !signup || !password ? null : pwOk ? "ok" : pwTouched ? "error" : null;
  const confirmStatus = !signup || !confirm ? null : confirm === password ? "ok" : "error";

  if (me.data) return <Navigate to="/" replace />;
  return (
    <div className="login-page">
      <main className="login" aria-labelledby="login-title">
        <h1 id="login-title">CRM Variation Studio</h1>
        <p className="lede">AI가 단계마다 후보를 만들고, 사람이 하나씩 골라 이메일을 완성합니다.</p>
        <div className="tabs" role="tablist" aria-label="로그인 방식">
          {(["login", "signup"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              className={`tab${mode === m ? " tab-active" : ""}`}
              onClick={() => {
                setMode(m);
                setError(null);
                setPwTouched(false);
              }}
            >
              {m === "login" ? "로그인" : "가입"}
            </button>
          ))}
        </div>
        <form onSubmit={submit} className="form-grid">
          <Field help={signup ? FIELD_HELP.nickname : FIELD_HELP.identifier} required status={signup && nickState ? (nickState.ok ? "ok" : "error") : null}>
            {(p) => (
              <div className="input-with-button">
                <input
                  {...p}
                  autoComplete="username"
                  value={identifier}
                  onChange={(e) => {
                    setIdentifier(e.target.value);
                    setNickState(null);
                  }}
                />
                {mode === "signup" && (
                  <button type="button" className="btn" onClick={checkNickname}>
                    중복 확인
                  </button>
                )}
              </div>
            )}
          </Field>
          {signup && nickState && (
            <p className={`rule ${nickState.ok ? "rule-ok" : "rule-bad"}`} role="status">
              <span aria-hidden="true">{nickState.ok ? "✓" : "✕"}</span> {nickState.text}
            </p>
          )}
          <Field
            // 가입 때는 아래 규칙 목록이 형식 규칙을 대신합니다(같은 문구를 두 번 쓰지 않음).
            help={{ label: FIELD_HELP.password.label, help: "" }}
            required
            status={pwStatus}
            after={
              signup && (
                <ul className="rule-list" aria-live="polite" aria-label="비밀번호 규칙">
                  {checks.map((c) => {
                    const state = !password ? "idle" : c.ok ? "ok" : pwTouched ? "bad" : "idle";
                    return (
                      <li key={c.id} className={`rule rule-${state}`}>
                        <span aria-hidden="true">{state === "ok" ? "✓" : state === "bad" ? "✕" : "·"}</span> {c.label}
                        <span className="sr-only">{state === "ok" ? " (충족)" : state === "bad" ? " (충족하지 않음)" : ""}</span>
                      </li>
                    );
                  })}
                </ul>
              )
            }
          >
            {(p) => (
              <PasswordInput
                {...p}
                autoComplete={signup ? "new-password" : "current-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onBlur={() => password && setPwTouched(true)}
              />
            )}
          </Field>
          {signup && (
            <Field
              help={FIELD_HELP.passwordConfirm}
              required
              status={confirmStatus}
              after={
                confirmStatus && (
                  <p className={`rule ${confirmStatus === "ok" ? "rule-ok" : "rule-bad"}`} aria-live="polite">
                    <span aria-hidden="true">{confirmStatus === "ok" ? "✓" : "✕"}</span> {confirmStatus === "ok" ? "비밀번호가 일치합니다." : "비밀번호가 일치하지 않습니다."}
                  </p>
                )
              }
            >
              {(p) => <PasswordInput {...p} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
            </Field>
          )}
          {error && (
            <p className="notice notice-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {mode === "login" ? "로그인" : "가입하고 시작하기"}
          </button>
        </form>
      </main>
      <AppFooter />
    </div>
  );
}
