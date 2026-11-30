import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import type { ProjectView } from "../types";
import { useToast } from "./Toasts";

interface SavedError {
  id: string;
  at: string;
  kind: string | null;
  stage: string | null;
  status: string | null;
  message: string;
}

const JOB_LABEL: Record<string, string> = { generate: "후보 생성", render: "이미지 생성", check_image: "이미지 검사", regenerate_image: "이미지 재생성", translate: "번역" };

/** 단계 하단 "오류 기록 (N)"(F-39): 저장된 작업 실패와 이번 세션의 요청 오류를 최신순으로 합칩니다. */
export function ErrorLog({ p }: { p: ProjectView }) {
  const { sessionErrors } = useToast();
  const q = useQuery({ queryKey: ["errors", p.id, p.job?.id, p.job?.status], queryFn: () => api.get<{ errors: SavedError[] }>(`/projects/${p.id}/errors`) });
  const rows = [
    ...(q.data?.errors ?? []).map((e) => ({
      key: `job-${e.id}`,
      at: e.at,
      source: `작업 실패${e.kind ? `: ${JOB_LABEL[e.kind] ?? e.kind}` : ""}${e.status === "waiting_retry" ? " (재개 대기)" : ""}`,
      text: e.message,
    })),
    ...sessionErrors.filter((e) => e.path.includes(p.id)).map((e) => ({ key: `s-${e.id}`, at: e.at, source: "요청 오류(이번 세션)", text: e.text })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  return (
    <details className="error-log">
      <summary>오류 기록 ({rows.length})</summary>
      {rows.length === 0 ? (
        <p className="muted small">기록된 오류가 없습니다.</p>
      ) : (
        <ol className="plain-list">
          {rows.map((r) => (
            <li key={r.key}>
              <span className="muted small">
                {new Date(r.at).toLocaleString("ko-KR")} · {r.source}
              </span>
              <p>{r.text}</p>
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}

/** "프롬프트 내보내기 (JSON)"(F-38): 서버 조회 결과로 브라우저에서 파일을 만듭니다. */
export function PromptExportButton({ p }: { p: ProjectView }) {
  const toast = useToast();
  return (
    <button
      type="button"
      className="btn btn-small"
      onClick={async () => {
        try {
          const data = await api.get<unknown>(`/projects/${p.id}/prompts`);
          const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
          const a = document.createElement("a");
          a.href = url;
          a.download = `prompts-${p.id.slice(0, 8)}.json`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch {
          toast.error("프롬프트를 내보내지 못했습니다.");
        }
      }}
    >
      프롬프트 내보내기 (JSON)
    </button>
  );
}
