import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lowCriteriaFeedback } from "@crm/domain";
import { api, ApiError } from "../api";
import type { ProjectView } from "../types";
import { useToast } from "./Toasts";

export interface ScoreV {
  id: string;
  target_kind: "candidate" | "assembly";
  variant_id: string | null;
  locale: string | null;
  stage: string | null;
  total: number;
  criteria: { id: string; name: string; score: number; rationale: string }[];
  model: string;
  rubric_version: number;
  at: string;
  stale: boolean;
  below_threshold: boolean;
}
export interface ScoresV {
  enabled: boolean;
  threshold: number | null;
  scope: string[];
  rubric: { id: string; name: string; version: number } | null;
  scores: ScoreV[];
}

export function useScores(p: ProjectView) {
  return useQuery({
    queryKey: ["scores", p.id, p.revision, p.job?.status],
    queryFn: () => api.get<ScoresV>(`/projects/${p.id}/scores`),
    enabled: p.settings.scoring.enabled,
  });
}

export function useScoreAction(p: ProjectView) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (target: unknown) => api.post<{ total: number; scores: ScoresV }>(`/projects/${p.id}/score`, { target }),
    onSuccess: (r) => {
      qc.setQueryData(["scores", p.id, p.revision, p.job?.status], r.scores);
      void qc.invalidateQueries({ queryKey: ["approval", p.id] });
      toast.info(`채점했습니다: ${r.total}점`);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "채점하지 못했습니다."),
  });
}

/** 점수 표시: 내용이나 기준이 바뀐 점수는 "이전 버전 기준"으로 흐리게, 점수선 미만은 표시(막지 않음) */
export function ScoreBox({ score, onScore, busy, onImportLow }: { score?: ScoreV; onScore?: () => void; busy?: boolean; onImportLow?: (text: string) => void }) {
  return (
    <div className={`score-box${score?.stale ? " stale" : ""}`}>
      {score ? (
        <>
          <p>
            <strong className="num">{score.total}점</strong>
            {score.below_threshold && <span className="badge badge-warn">점수선 미만</span>}
            {score.stale && <span className="muted small"> 이전 버전 기준</span>}
          </p>
          <details className="small">
            <summary>기준별 점수</summary>
            <ul className="plain-list">
              {score.criteria.map((c) => (
                <li key={c.id}>
                  {c.name} <span className="num">{c.score}</span>: {c.rationale}
                </li>
              ))}
            </ul>
            <p className="muted">
              {score.model} · 기준 v{score.rubric_version} · {new Date(score.at).toLocaleString("ko-KR")}
            </p>
          </details>
          {onImportLow && lowCriteriaFeedback(score.criteria) && (
            <button type="button" className="btn-text small" onClick={() => onImportLow(lowCriteriaFeedback(score.criteria))}>
              낮은 기준을 피드백으로 가져오기
            </button>
          )}
        </>
      ) : (
        <p className="muted small">점수 없음</p>
      )}
      {onScore && (
        <button type="button" className="btn-text small" disabled={busy} onClick={onScore}>
          {score ? "다시 채점" : "채점"}
        </button>
      )}
    </div>
  );
}

interface Criterion {
  id: string;
  name: string;
  description: string;
  weight: number;
  target: "copy" | "image" | "assembly";
  anchors: { "0": string; "50": string; "100": string };
}
interface RubricList {
  rubrics: { id: string; name: string; version: number; scope: string[]; criteria: Criterion[] }[];
  presets: { key: string; name: string; criteria: string[] }[];
}

/** 채점 기준 고르기·만들기·고치기(계정 단위, 고치면 새 버전) */
export function RubricPanel({ selected, onSelect }: { selected: string | null; onSelect: (id: string) => void }) {
  const q = useQuery({ queryKey: ["rubrics"], queryFn: () => api.get<RubricList>("/rubrics") });
  const qc = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState<{ id: string; name: string; scope: string[]; criteria: Criterion[] } | null>(null);
  const save = useMutation({
    mutationFn: (body: unknown) => api.post<RubricList & { id: string; version: number }>("/rubrics", body),
    onSuccess: (r) => {
      qc.setQueryData(["rubrics"], r);
      toast.info(`채점 기준을 저장했습니다(v${r.version}).`);
      onSelect(r.id);
      setEditing(null);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "저장하지 못했습니다."),
  });
  if (!q.data) return null;
  const current = q.data.rubrics.find((r) => r.id === selected);
  const up = (i: number, patch: Partial<Criterion>) => setEditing((e) => (e ? { ...e, criteria: e.criteria.map((c, j) => (j === i ? { ...c, ...patch } : c)) } : e));
  return (
    <div className="rubric-panel">
      <div className="panel-row">
        <label className="inline-select">
          <span className="muted">채점 기준</span>
          <select value={selected ?? ""} onChange={(e) => e.target.value && onSelect(e.target.value)}>
            <option value="">고르기</option>
            {q.data.rubrics.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} (v{r.version})
              </option>
            ))}
          </select>
        </label>
        {q.data.presets.map((p) => (
          <button key={p.key} type="button" className="btn btn-small" disabled={save.isPending} onClick={() => save.mutate({ action: "copy_preset", preset_key: p.key })}>
            프리셋 복사: {p.name}
          </button>
        ))}
        {current && !editing && (
          <button type="button" className="btn-text" onClick={() => setEditing({ id: current.id, name: current.name, scope: current.scope, criteria: current.criteria })}>
            기준 고치기
          </button>
        )}
      </div>
      {editing && (
        <div className="rubric-editor">
          <input aria-label="채점 기준 이름" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          {editing.criteria.map((c, i) => (
            <fieldset key={c.id} className="criterion">
              <legend>{c.id}</legend>
              <div className="crop-grid">
                <label>
                  <span className="muted">이름</span>
                  <input value={c.name} onChange={(e) => up(i, { name: e.target.value })} />
                </label>
                <label>
                  <span className="muted">가중치</span>
                  <input type="number" min={0.1} max={10} step={0.1} value={c.weight} onChange={(e) => up(i, { weight: Number(e.target.value) })} />
                </label>
                <label>
                  <span className="muted">대상</span>
                  <select value={c.target} onChange={(e) => up(i, { target: e.target.value as Criterion["target"] })}>
                    <option value="copy">카피</option>
                    <option value="image">이미지</option>
                    <option value="assembly">조립본</option>
                  </select>
                </label>
              </div>
              <label>
                <span className="muted">설명</span>
                <input value={c.description} onChange={(e) => up(i, { description: e.target.value })} />
              </label>
              {(["0", "50", "100"] as const).map((k) => (
                <label key={k}>
                  <span className="muted">{k}점</span>
                  <input value={c.anchors[k]} onChange={(e) => up(i, { anchors: { ...c.anchors, [k]: e.target.value } })} />
                </label>
              ))}
            </fieldset>
          ))}
          <div className="panel-row">
            <button type="button" className="btn btn-primary btn-small" disabled={save.isPending} onClick={() => save.mutate({ action: "update", rubric_id: editing.id, body: { name: editing.name, scope: editing.scope, criteria: editing.criteria } })}>
              새 버전으로 저장
            </button>
            <button type="button" className="btn-text" onClick={() => setEditing(null)}>
              취소
            </button>
          </div>
          <p className="muted small">고치면 버전이 올라가고, 이전 버전 점수는 "이전 버전 기준"으로 표시됩니다(비교하지 않음).</p>
        </div>
      )}
    </div>
  );
}
