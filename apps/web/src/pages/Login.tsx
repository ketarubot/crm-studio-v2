import { useState } from "react";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FIELD_HELP, validateNickname, validatePassword } from "@crm/domain";
import { api, ApiError } from "../api";
import { Field } from "../components/Field";
import { AppFooter } from "../components/AppHeader";

export function LoginPage() {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [nickState, setNickState] = useState<string | null>(null);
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
    if (v) return setNickState(v);
    const r = await api.post<{ available: boolean }>("/auth/check-nickname", { nickname: identifier }).catch(() => null);
    setNickState(r ? (r.available ? "사용할 수 있는 닉네임입니다." : "이미 사용 중인 닉네임입니다.") : "확인하지 못했습니다. 다시 시도하세요.");
  };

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
              }}
            >
              {m === "login" ? "로그인" : "가입"}
            </button>
          ))}
        </div>
        <form onSubmit={submit} className="form-grid">
          <Field help={mode === "signup" ? FIELD_HELP.nickname : FIELD_HELP.identifier} required>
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
          {mode === "signup" && nickState && <p className="field-help">{nickState}</p>}
          <Field help={FIELD_HELP.password} required>
            {(p) => (
              <input
                {...p}
                type="password"
                autoComplete={mode === "signup" ? "new-password" : "current-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          {mode === "signup" && (
            <Field help={FIELD_HELP.passwordConfirm} required>
              {(p) => <input {...p} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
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
