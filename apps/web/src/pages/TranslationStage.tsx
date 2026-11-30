import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { COPY_ROLES, FIELD_HELP } from "@crm/domain";
import { api, ApiError } from "../api";
import { Field, useRequired } from "../components/Field";
import { StageGuide } from "../components/StageGuide";
import { useToast } from "../components/Toasts";
import { ACTIVE_JOB } from "../hooks";
import { local } from "../store";
import type { ProjectView } from "../types";

interface Issue {
  type?: string;
  message?: string;
  suggestion?: string;
  severity?: string;
}
interface SegmentV {
  id: string;
  slot_key: string;
  source: string;
  current_source: string | null;
  text: string;
  status: "ok" | "issue" | "fixed" | "stale";
  deterministic_issues: Issue[];
  ai_issues: Issue[];
  ack_ref: string;
}
interface LocaleV {
  locale: string;
  translation_id: string | null;
  confirmed: boolean;
  stale: boolean;
  ai_fix_left: number;
  confirmation: { reviewer: string; at: string; valid: boolean } | null;
  segments: SegmentV[];
}
interface Warning {
  kind: string;
  target_ref: string;
  warning_hash: string;
  acknowledged: unknown;
}

const STATUS: Record<string, string> = { ok: "문제 없음", issue: "문제 있음", fixed: "고침", stale: "원문 바뀜" };

function slotName(p: ProjectView, key: string) {
  if (key === "$subject") return "메일 제목";
  if (key.endsWith("/$alt")) return `${p.pods.find((x) => key.startsWith(x.id))?.label ?? ""} 대체 텍스트`;
  const s = p.slots.find((x) => x.slot_key === key);
  return `${p.pods.find((x) => x.id === s?.pod_id)?.label ?? key}${s?.item_index ? ` 카드 ${s.item_index + 1}` : ""} · ${COPY_ROLES.find((r) => r.key === s?.role)?.label ?? s?.role ?? ""}`;
}

export function TranslationStage({ p }: { p: ProjectView }) {
  const q = useQuery({ queryKey: ["translations", p.id, p.revision, p.job?.status], queryFn: () => api.get<{ base_locale: string; has_assembly: boolean; locales: LocaleV[] }>(`/projects/${p.id}/translations`) });
  const approval = useQuery({ queryKey: ["approval", p.id, p.revision, p.job?.status], queryFn: () => api.get<{ warnings: Warning[] }>(`/projects/${p.id}/approval`) });
  const [active, setActive] = useState(p.settings.target_locales[0] ?? "");
  const running = !!p.job && ACTIVE_JOB.includes(p.job.status);
  if (!q.data) return <p role="status">불러오는 중입니다.</p>;
  const loc = q.data.locales.find((l) => l.locale === active) ?? q.data.locales[0];
  return (
    <>
      <div className="step-head">
        <h1 id="step-title">번역</h1>
        <p className="received">전달받은 데이터: 조립본({q.data.base_locale}) → {p.settings.target_locales.join(", ")}</p>
      </div>
      <StageGuide
        stage="translation"
        human="언어마다 번역을 실행하고, 문제가 있는 구간을 직접 고치거나 AI에게 다시 맡긴 뒤 언어별로 확인합니다."
        ai="조립본의 모든 텍스트(제목·고지 포함)를 번역하고(언어당 1회), 다른 프롬프트로 원문과 대조해 검증합니다(언어당 1회). 수치·®·™·용어집·길이는 AI 없이 검사합니다."
        note="고지는 'AI 검증 통과'가 법적 승인을 뜻하지 않습니다. 조립 텍스트를 고치면 해당 구간을 다시 번역해야 합니다."
      />
      {!q.data.has_assembly && <p className="notice notice-caution">조립본이 있어야 번역할 수 있습니다.</p>}
      {running && p.job?.kind === "translate" && (
        <p className="notice notice-progress" role="status">
          {p.job.message}
        </p>
      )}
      {p.job?.kind === "translate" && (p.job.status === "failed" || p.job.status === "waiting_retry") && <p className="notice notice-error">{p.job.error ?? p.job.message}</p>}
      {q.data.locales.length > 1 && (
        <div className="tabs" role="tablist" aria-label="대상 언어">
          {q.data.locales.map((l) => (
            <button key={l.locale} type="button" role="tab" aria-selected={l.locale === loc?.locale} className={`tab${l.locale === loc?.locale ? " tab-active" : ""}`} onClick={() => setActive(l.locale)}>
              {l.locale} {l.confirmed ? "✓" : ""}
            </button>
          ))}
        </div>
      )}
      {loc && <LocalePanel key={loc.locale} p={p} loc={loc} warnings={approval.data?.warnings ?? []} running={running} />}
    </>
  );
}

function LocalePanel({ p, loc, warnings, running }: { p: ProjectView; loc: LocaleV; warnings: Warning[]; running: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [reviewer, setReviewer] = useState(local.reviewer());
  const reviewerReq = useRequired("검수자 이름을 입력하세요.");
  const [picked, setPicked] = useState<string[]>([]);
  const refresh = (proj?: ProjectView) => {
    if (proj) qc.setQueryData(["project", p.id], proj);
    void qc.invalidateQueries({ queryKey: ["translations", p.id] });
    void qc.invalidateQueries({ queryKey: ["approval", p.id] });
  };
  const post = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => api.post<{ project?: ProjectView }>(`/projects/${p.id}${path}`, body),
    onSuccess: (r) => refresh(r.project),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "요청을 처리하지 못했습니다."),
  });
  const base = `/translations/${loc.locale}`;
  const hasFree = p.pods.length > 0;
  return (
    <section className="section" aria-labelledby={`loc-${loc.locale}`}>
      <div className="product-head">
        <h2 id={`loc-${loc.locale}`}>{loc.locale}</h2>
        <p className={`product-status${loc.confirmed ? " ok" : ""}`}>{loc.confirmed ? `확인됨 (${loc.confirmation?.reviewer})` : loc.stale ? "원문이 바뀌어 다시 번역 필요" : loc.translation_id ? "확인 전" : "번역 전"}</p>
      </div>
      <div className="actions actions-start">
        <button type="button" className="btn btn-primary" disabled={running || post.isPending} onClick={() => post.mutate({ path: `${base}/run`, body: {} }, { onSuccess: () => toast.info(`${loc.locale} 번역을 시작했습니다.`) })}>
          {loc.translation_id ? "다시 번역" : "번역 실행"}
        </button>
        {hasFree && loc.translation_id && (
          <button type="button" className="btn" disabled={post.isPending} onClick={() => post.mutate({ path: "/assembly/render-free", body: { locale: loc.locale } }, { onSuccess: () => toast.info("자유 배치 POD를 이 언어로 렌더링했습니다.") })}>
            자유 배치 렌더링({loc.locale})
          </button>
        )}
      </div>
      {loc.segments.length > 0 && (
        <>
          <table className="seg-table">
            <thead>
              <tr>
                <th scope="col">
                  <span className="sr-only">AI 재수정 선택</span>
                </th>
                <th scope="col">원문</th>
                <th scope="col">번역</th>
              </tr>
            </thead>
            <tbody>
              {loc.segments.map((s) => (
                <SegmentRow
                  key={s.id}
                  p={p}
                  s={s}
                  warning={warnings.find((w) => w.target_ref === s.ack_ref)}
                  picked={picked.includes(s.id)}
                  onPick={(on) => setPicked((x) => (on ? [...x, s.id] : x.filter((y) => y !== s.id)))}
                  onSave={(text) => post.mutate({ path: `${base}/segment`, body: { segment_id: s.id, text } })}
                  onAck={(w) => post.mutate({ path: "/acknowledge", body: { target_kind: "translation", target_ref: w.target_ref, warning_hash: w.warning_hash, reviewer: reviewer.trim() || "검수" } })}
                />
              ))}
            </tbody>
          </table>
          <div className="actions actions-start">
            <button type="button" className="btn" disabled={!picked.length || loc.ai_fix_left <= 0 || post.isPending} onClick={() => post.mutate({ path: `${base}/refix`, body: { segment_ids: picked } }, { onSuccess: () => setPicked([]) })}>
              고른 구간 AI 재수정 ({loc.ai_fix_left}회 남음)
            </button>
          </div>
          <div className="confirm-box">
            <Field help={FIELD_HELP.reviewer} required error={reviewerReq.error}>
              {(f) => (
                <input
                  {...f}
                  ref={reviewerReq.ref}
                  maxLength={80}
                  value={reviewer}
                  onChange={(e) => {
                    reviewerReq.clear();
                    setReviewer(e.target.value);
                  }}
                />
              )}
            </Field>
            <button
              type="button"
              className="btn btn-primary"
              disabled={loc.stale || post.isPending}
              onClick={() => {
                if (!reviewerReq.check(reviewer)) return;
                local.setReviewer(reviewer.trim());
                post.mutate({ path: `${base}/confirm`, body: { reviewer: reviewer.trim() } }, { onSuccess: () => toast.info(`${loc.locale} 번역을 확인했습니다.`) });
              }}
            >
              {loc.locale} 확인
            </button>
          </div>
        </>
      )}
    </section>
  );
}

function SegmentRow({ p, s, warning, picked, onPick, onSave, onAck }: { p: ProjectView; s: SegmentV; warning?: Warning; picked: boolean; onPick: (on: boolean) => void; onSave: (t: string) => void; onAck: (w: Warning) => void }) {
  const [text, setText] = useState(s.text);
  useEffect(() => setText(s.text), [s.text]);
  const issues = [...s.deterministic_issues, ...s.ai_issues];
  return (
    <tr className={`seg seg-${s.status}`}>
      <td>
        <input type="checkbox" aria-label={`${slotName(p, s.slot_key)} AI 재수정에 포함`} checked={picked} onChange={(e) => onPick(e.target.checked)} />
      </td>
      <td>
        <p className="muted small">{slotName(p, s.slot_key)}</p>
        <p>{s.current_source ?? s.source}</p>
        {s.status === "stale" && <p className="small field-error-text">원문이 바뀌었습니다(번역 당시: {s.source}).</p>}
      </td>
      <td>
        <textarea aria-label={`${slotName(p, s.slot_key)} 번역`} rows={1} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="panel-row">
          <span className={`ai-status ai-${s.status === "issue" ? "fail" : s.status === "stale" ? "uncertain" : "pass"} small`}>{STATUS[s.status]}</span>
          {text !== s.text && (
            <button type="button" className="btn btn-small" onClick={() => onSave(text)}>
              저장
            </button>
          )}
        </div>
        {issues.length > 0 && (
          <ul className="plain-list small">
            {issues.map((i, k) => (
              <li key={k}>
                ⚠ {i.message ?? i.suggestion}
                {i.suggestion && i.message && !i.message.includes(i.suggestion) ? ` (제안: ${i.suggestion})` : ""}
              </li>
            ))}
          </ul>
        )}
        {warning && !warning.acknowledged && (
          <button type="button" className="btn-text small" onClick={() => onAck(warning)}>
            이 문제를 확인함
          </button>
        )}
        {warning?.acknowledged ? <p className="small ok-text">확인함</p> : null}
      </td>
    </tr>
  );
}
