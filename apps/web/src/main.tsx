import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Link, Navigate, Outlet, RouterProvider, createRootRoute, createRoute, createRouter, useNavigate, useParams } from "@tanstack/react-router";
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./styles.css";
import { api, ApiError, BASE } from "./api";
import { AppFooter, AppHeader } from "./components/AppHeader";
import { ToastProvider } from "./components/Toasts";
import { UnsavedGuard } from "./components/UnsavedGuard";
import { DirtyProvider } from "./dirty";
import { LoginPage } from "./pages/Login";
import { NewProjectPage } from "./pages/NewProject";
import { ProjectIndex, ProjectStepPage } from "./pages/ProjectPages";
import { useProject } from "./hooks";
import { ProjectsPage } from "./pages/Projects";
import { ReportsPage } from "./pages/Reports";
import { HelpPage } from "./pages/Help";
import { useGlobalShortcuts } from "./shortcuts";
import { local } from "./store";
import type { User } from "./types";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2, refetchOnWindowFocus: false } },
});

function useMe() {
  return useQuery({ queryKey: ["me"], queryFn: () => api.get<{ user: User }>("/auth/me").then((r) => r.user) });
}

/** 로그인이 필요한 화면의 틀: 헤더 + 본문 + 푸터 */
function AuthedLayout() {
  const me = useMe();
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { id?: string };
  const project = useProject(params.id ?? "");
  useGlobalShortcuts();
  useEffect(() => {
    if (me.error instanceof ApiError && me.error.status === 401) void navigate({ to: "/login" });
  }, [me.error, navigate]);
  if (!me.data) return <p role="status">{me.isError ? "로그인 정보를 확인하지 못했습니다." : "불러오는 중입니다."}</p>;
  const running = !!params.id && !!project.data?.job && ["queued", "running"].includes(project.data.job.status);
  return (
    <div className="app">
      <a className="skip" href="#content">
        본문으로 건너뛰기
      </a>
      <AppHeader nickname={me.data.nickname} projectRunning={running} />
      <div id="content" className="app-body">
        <Outlet />
      </div>
      <AppFooter />
      <UnsavedGuard />
    </div>
  );
}

/** 첫 화면(F-05): 기억한 프로젝트가 있으면 열고, 없으면 프로젝트 기록 */
function Home() {
  const last = local.lastProject();
  return last ? <Navigate to="/p/$id" params={{ id: last }} replace /> : <Navigate to="/projects" replace />;
}

const rootRoute = createRootRoute({ component: () => <Outlet /> });
const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login", component: LoginPage });
const authed = createRoute({ getParentRoute: () => rootRoute, id: "authed", component: AuthedLayout });
const homeRoute = createRoute({ getParentRoute: () => authed, path: "/", component: Home });
const projectsRoute = createRoute({ getParentRoute: () => authed, path: "/projects", component: ProjectsPage });
const newRoute = createRoute({ getParentRoute: () => authed, path: "/new", component: NewProjectPage });
const reportsRoute = createRoute({ getParentRoute: () => authed, path: "/reports", component: ReportsPage });
const helpRoute = createRoute({ getParentRoute: () => authed, path: "/help", component: HelpPage });
const projectRoute = createRoute({ getParentRoute: () => authed, path: "/p/$id", component: ProjectIndex });
const stepRoute = createRoute({ getParentRoute: () => authed, path: "/p/$id/$step", component: ProjectStepPage });

const routeTree = rootRoute.addChildren([loginRoute, authed.addChildren([homeRoute, projectsRoute, newRoute, reportsRoute, helpRoute, projectRoute, stepRoute])]);
const router = createRouter({ routeTree, basepath: BASE || "/", defaultNotFoundComponent: () => (
    <main className="page-single">
      <p>찾을 수 없는 화면입니다. 주소를 확인하세요.</p>
      <p>
        <Link to="/projects">프로젝트 기록으로 가기</Link>
      </p>
    </main>
  ),
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <DirtyProvider>
          <RouterProvider router={router} />
        </DirtyProvider>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
