import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FIELD_HELP } from "@crm/domain";
import { api, ApiError, BASE } from "../api";
import { Field, useRequired } from "../components/Field";
import { StageGuide } from "../components/StageGuide";
import { useToast } from "../components/Toasts";
import { local } from "../store";
import type { ProjectView } from "../types";

interface Warning {
  kind: string;
  target_ref: string;
  label: string;
  message: string;
  warning_hash: string;
  acknowledged: { id: string; reviewer: string; at: string; note: string | null } | null;
}
interface Approval {
  warnings: Warning[];
  blockers: string[];
  can_finalize: boolean;
  selections: { stage: string; label: string; title: string | null; reviewer: string | null; note: string | null; auto: boolean }[];
  final: { id: string; reviewer: string; at: string; checks: Record<string, boolean>; content_hashes: Record<string, string> } | null;
  last_invalidated: { at: string; reason: string } | null;
}

const KIND_LABEL: Record<string, string> = { product_check: "제품 외형 검사", readability: "겹침·가독성", score: "점수선", translation: "번역 검증" };
const CHECKS = [
  ["facts", "제품 사실"],
  ["copy", "카피와 여백(600/375)"],
  ["images", "이미지"],
  ["legal", "필수 고지"],
] as const;

export function FinalStage({ p }: { p: ProjectView }) {
  const q = useQuery({ queryKey: ["approval", p.id, p.revision], queryFn: () => api.get<Approval>(`/projects/${p.id}/approval`) });
  const qc = useQueryClient();
  const toast = useToast();
  const [reviewer, setReviewer] = useState(local.reviewer());
  const reviewerReq = useRequired("승인자 이름을 입력하세요.");
  const [checks, setChecks] = useState<Record<string, boolean>>({ facts: false, copy: false, images: false, legal: false });
  const post = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => api.post<{ project: ProjectView; approval: Approval }>(`/projects/${p.id}${path}`, body),
    onSuccess: (r) => {
      qc.setQueryData(["project", p.id], r.project);
      qc.setQueryData(["approval", p.id, r.project.revision], r.approval);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "요청을 처리하지 못했습니다."),
  });
  if (!q.data) return <p role="status">불러오는 중입니다.</p>;
  const a = q.data;
  const allChecked = CHECKS.every(([k]) => checks[k]);
  const finalize = () => {
    if (!reviewerReq.check(reviewer)) return;
    local.setReviewer(reviewer.trim());
    post.mutate({ path: "/finalize", body: { reviewer: reviewer.trim(), checks } }, { onSuccess: () => toast.info("최종 승인했습니다.") });
  };

  return (
    <>
      <div className="step-head">
        <h1 id="step-title">최종 승인</h1>
        <p className="received">전달받은 데이터: 조립본{p.settings.target_locales.length ? `과 번역(${p.settings.target_locales.join(", ")})` : ""}</p>
      </div>
      <StageGuide
        stage="final"
        human="경고가 붙은 항목을 확인하고, 체크리스트 4개를 확인한 뒤 조립본 전체를 한 번 승인합니다. 승인한 뒤 ZIP으로 내보냅니다."
        ai="이 단계에서는 AI를 호출하지 않습니다."
        note="승인한 뒤 내용을 바꾸면 승인이 취소됩니다. 고지는 'AI 검증 통과'가 법적 승인을 뜻하지 않습니다."
      />

      {a.last_invalidated && (
        <p className="notice notice-caution">
          이전 최종 승인이 취소되었습니다: {a.last_invalidated.reason} ({new Date(a.last_invalidated.at).toLocaleString("ko-KR")})
        </p>
      )}

      {a.final ? (
        <section className="section final-done" aria-labelledby="final-title">
          <h2 id="final-title">승인됨</h2>
          <p>
            {a.final.reviewer}님이 {new Date(a.final.at).toLocaleString("ko-KR")}에 승인했습니다.
          </p>
          <ul className="plain-list small">
            {Object.entries(a.final.content_hashes).map(([l, h]) => (
              <li key={l}>
                {l} HTML 해시 <span className="num">{h.slice(0, 16)}</span>
              </li>
            ))}
          </ul>
          <div className="actions actions-start">
            <a className="btn btn-primary" href={`${BASE}/api/projects/${p.id}/export`}>
              ZIP 내려받기
            </a>
            <a className="btn" href={`${BASE}/api/projects/${p.id}/manifest`}>
              manifest.json 내려받기
            </a>
          </div>
          <p className="section-note">ZIP을 만들 때 파일과 HTML이 승인 때와 같은지 다시 확인합니다. 발송 전에 README.txt를 읽어 주세요.</p>
        </section>
      ) : (
        <div className="final-layout">
          <div className="final-main">
            <section className="section" aria-labelledby="warn-title">
              <h2 id="warn-title">확인이 필요한 경고 ({a.warnings.length})</h2>
              {a.warnings.length === 0 && <p className="muted">확인할 경고가 없습니다.</p>}
              <ul className="warning-list">
                {a.warnings.map((w) => (
                  <WarningItem key={w.target_ref} w={w} busy={post.isPending} onAck={(note) => reviewerReq.check(reviewer) && post.mutate({ path: "/acknowledge", body: { target_kind: w.kind, target_ref: w.target_ref, warning_hash: w.warning_hash, reviewer: reviewer.trim(), note } })} />
                ))}
              </ul>
            </section>
            <section className="section" aria-labelledby="sel-title">
              <h2 id="sel-title">선택 이력</h2>
              <table className="table-compact">
                <tbody>
                  {a.selections.map((s) => (
                    <tr key={s.stage}>
                      <th scope="row">{s.label}</th>
                      <td>{s.auto ? "자동 선택(고를 순서가 하나뿐)" : s.title ? `${s.title} · ${s.reviewer}: ${s.note}` : "선택 없음"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>
          <aside className="final-panel" aria-labelledby="approve-title">
            <h2 id="approve-title">조립본 전체 승인</h2>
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
            <fieldset className="choice-group">
              <legend>체크리스트</legend>
              {CHECKS.map(([k, label]) => (
                <label key={k} className="choice">
                  <input type="checkbox" checked={checks[k]} onChange={(e) => setChecks({ ...checks, [k]: e.target.checked })} />
                  <span>{label}</span>
                </label>
              ))}
            </fieldset>
            {a.blockers.length > 0 && (
              <div className="blockers">
                <p className="small">
                  <strong>남은 항목 {a.blockers.length}개</strong>
                </p>
                <ul className="plain-list small">
                  {a.blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              </div>
            )}
            <button type="button" className="btn btn-primary" disabled={!a.can_finalize || !allChecked || post.isPending} onClick={finalize}>
              최종 승인
            </button>
            {!allChecked && a.can_finalize && <p className="muted small">체크리스트 4개를 모두 확인하세요.</p>}
            <a className="btn-text small" href={`${BASE}/api/projects/${p.id}/manifest`}>
              manifest.json은 승인 전에도 받을 수 있습니다
            </a>
          </aside>
        </div>
      )}
    </>
  );
}

function WarningItem({ w, busy, onAck }: { w: Warning; busy: boolean; onAck: (note: string) => void }) {
  const [note, setNote] = useState("");
  return (
    <li className={`warning-item${w.acknowledged ? " acked" : ""}`}>
      <p>
        <span className="badge badge-quiet">{KIND_LABEL[w.kind] ?? w.kind}</span> <strong>{w.label}</strong>
      </p>
      <p className="small">{w.message}</p>
      {w.acknowledged ? (
        <p className="small ok-text">
          확인함: {w.acknowledged.reviewer} · {new Date(w.acknowledged.at).toLocaleString("ko-KR")}
          {w.acknowledged.note ? ` · ${w.acknowledged.note}` : ""}
        </p>
      ) : (
        <div className="panel-row">
          <input className="input-inline" aria-label={`${w.label} 확인 메모`} placeholder="확인 메모(선택)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => onAck(note)}>
            확인함
          </button>
        </div>
      )}
    </li>
  );
}
