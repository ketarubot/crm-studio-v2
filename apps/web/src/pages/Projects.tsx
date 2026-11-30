import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { PERSONA_PRESETS } from "@crm/domain";
import { api } from "../api";
import type { ProjectListItem } from "../types";

const STAGE_LABEL: Record<string, string> = { setup: "설정", order: "순서", copy: "카피", image: "이미지", assembly: "조립", final: "최종 승인" };
const STATUS_LABEL: Record<string, string> = {
  ready: "생성 전",
  generating: "생성 중",
  queued: "작업 대기",
  running: "작업 중",
  waiting_retry: "재개 대기",
  failed: "실패",
  designed: "프롬프트 검수 대기",
  awaiting_selection: "선택 대기",
  expired: "다시 생성 필요",
  locked: "앞 단계 선택 필요",
  idle: "생성 전",
  editing: "편집 중",
  approved: "승인 완료",
};
const personaLabel = (k: string | null) => PERSONA_PRESETS.find((p) => p.key === k)?.label ?? (k === "custom" ? "직접 작성" : "-");
const fmt = (iso: string) => new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

type Sort = "updated" | "created" | "name";
const SORTS: [Sort, string][] = [
  ["updated", "최근 수정순"],
  ["created", "최근 만든 순"],
  ["name", "제품 이름순"],
];
const nameOf = (p: ProjectListItem) => (p.product_names.length ? p.product_names.join(", ") : "제품 없음");

/** 프로젝트 기록(F-04): 기본은 최근 수정순, 제품 이름으로 찾기 */
export function ProjectsPage() {
  const q = useQuery({ queryKey: ["projects"], queryFn: () => api.get<{ projects: ProjectListItem[] }>("/projects") });
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("updated");
  const all = q.data?.projects ?? [];
  const needle = query.trim().toLowerCase();
  const shown = all
    .filter((p) => !needle || nameOf(p).toLowerCase().includes(needle) || personaLabel(p.persona).toLowerCase().includes(needle))
    .sort((a, b) =>
      sort === "name" ? nameOf(a).localeCompare(nameOf(b), "ko") : sort === "created" ? b.created_at.localeCompare(a.created_at) : b.updated_at.localeCompare(a.updated_at),
    );
  return (
    <main className="page-single" aria-labelledby="projects-title">
      <div className="page-head">
        <h1 id="projects-title">프로젝트 기록</h1>
        <Link to="/new" className="btn btn-primary">
          새 프로젝트
        </Link>
      </div>
      {q.isPending && <p role="status">불러오는 중입니다.</p>}
      {q.isError && <p className="notice notice-error">{(q.error as Error).message}</p>}
      {q.data && q.data.projects.length === 0 && (
        <div className="empty-state">
          <p>아직 만든 프로젝트가 없습니다. 예제로 시작하면 제품과 POD 구조가 채워진 프로젝트를 바로 볼 수 있습니다.</p>
          <Link to="/new" className="btn btn-primary">
            새 프로젝트 만들기
          </Link>
        </div>
      )}
      {all.length > 0 && (
        <div className="list-tools">
          <label>
            찾기
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="제품 이름이나 페르소나" />
          </label>
          <label>
            정렬
            <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
              {SORTS.map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {needle && (
            <p className="muted small" role="status">
              {all.length}개 중 {shown.length}개
            </p>
          )}
        </div>
      )}
      {all.length > 0 && shown.length === 0 && <p className="empty">"{query.trim()}"에 맞는 프로젝트가 없습니다.</p>}
      {shown.length > 0 && (
        <table className="table-list">
          <thead>
            <tr>
              <th scope="col">제품</th>
              <th scope="col">페르소나</th>
              <th scope="col">진행</th>
              <th scope="col">수정</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id}>
                <td>
                  <Link to="/p/$id" params={{ id: p.id }}>
                    {nameOf(p)}
                  </Link>
                </td>
                <td>{personaLabel(p.persona)}</td>
                <td>
                  {STAGE_LABEL[p.stage] ?? p.stage} <span className={`status status-${p.status}`}>{STATUS_LABEL[p.status] ?? p.status}</span>
                </td>
                <td className="num">{fmt(p.updated_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
