import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import type { ProjectView } from "./types";

export const ACTIVE_JOB = ["queued", "running"];

export function useProject(id: string) {
  return useQuery({
    queryKey: ["project", id],
    queryFn: () => api.get<{ project: ProjectView }>(`/projects/${id}`).then((r) => r.project),
    enabled: !!id,
    // 작업 중에는 1초마다 진행 상황을 가져옵니다(F-40, 폴링)
    refetchInterval: (q) => (q.state.data?.job && ACTIVE_JOB.includes(q.state.data.job.status) ? 1000 : false),
  });
}
