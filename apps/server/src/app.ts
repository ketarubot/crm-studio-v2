import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import { staticFiles } from "./static.js";
import { z, ZodError } from "zod";
import type { Db } from "@crm/db";
import {
  COPY_ROLES,
  FIELD_HELP,
  IMAGE_PURPOSES,
  INPUT_MODE_NOTE,
  LAYOUTS,
  LOCALE_POLICIES,
  MSG,
  PERSONA_PRESETS,
  POD_TYPES,
  PRODUCT_CATEGORIES,
  RUBRIC_PRESETS,
} from "@crm/domain";
import {
  AppError,
  AuthService,
  DEFAULT_AUTH_CONFIG,
  SESSION_TTL_MS,
  buildProjectView,
  listRubrics,
  saveRubric,
  scoreTarget,
  scoresView,
  errorLog,
  promptExport,
  qualityReport,
  ragAbReport,
  type PriceTable,
  aiRefix,
  confirmTranslation,
  fixSegment,
  requestTranslation,
  translationView,
  acknowledgeWarning,
  approvalView,
  buildManifest,
  exportZip,
  finalizeProject,
  aiReadabilityCheck,
  assemblyPreview,
  assemblyView,
  editAssembly,
  readAssemblyFile,
  regenerateAssemblyImage,
  renderFreePods,
  suggestAssembly,
  approveRender,
  editImagePrompt,
  imageDetails,
  readImageFile,
  recheckImage,
  regenerateImage,
  rerenderStale,
  analyzeFeatures,
  confirmFeatures,
  proposeFeatureFields,
  readReferenceFile,
  saveFeatureDraft,
  updatePodReferences,
  updateProductReferences,
  editCandidate,
  listRounds,
  saveFeedback,
  suggestCandidate,
  createExampleProject,
  createProject,
  updateBrief,
  updatePods,
  updateSettings,
  listHistory,
  listProjects,
  recoverInterruptedJobs,
  requestGenerate,
  resumeJob,
  selectCandidate,
  toAppError,
  type AuthConfig,
  type SessionUser,
  type BlobStore,
  type PodRasterizer,
  type TextModel,
  collectFromUrl,
  createProjectFromCollection,
  type CrawlDeps,
} from "@crm/app";
import type { ServerConfig } from "./config.js";

// 검증 오류 문구를 한국어로(앱 UI·오류 메시지는 한국어, 원칙 7)
z.config(z.locales.ko());

export const SESSION_COOKIE = "crm_session";

const PATH_WORDS: Record<string, string> = {
  products: "제품",
  pods: "POD",
  copy_slots: "카피 슬롯",
  image_slots: "이미지 슬롯",
  item_sources: "카드",
  brief: "브리프",
  settings: "설정",
  scoring: "채점",
  target_locales: "대상 언어",
};

/** 검증 오류 위치를 사람이 읽는 말로: ["pods", 1, "copy_slots", 0, "source_text"] → "POD 2 > 카피 슬롯 1: " */
export function humanizePath(path: PropertyKey[]): string {
  const parts: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const word = PATH_WORDS[String(path[i])];
    if (!word) continue;
    const next = path[i + 1];
    parts.push(typeof next === "number" ? `${word} ${next + 1}` : word);
  }
  return parts.length ? `${parts.join(" > ")}: ` : "";
}

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

export interface AppDeps {
  db: Db;
  config: ServerConfig;
  auth?: AuthConfig;
  /** AI 수정 제안(동기 호출)에 쓰는 텍스트 모델. 없으면 503 */
  textModel?: TextModel | null;
  /** 비전 모델(특징 채우기). 없으면 503 */
  visionModel?: TextModel | null;
  /** 레퍼런스 파일 저장소 */
  blobs: BlobStore;
  translator?: TextModel | null;
  verifier?: TextModel | null;
  scorer?: TextModel | null;
  /** 자유 배치 렌더링·가독성 캡처(Playwright). 없으면 503 */
  rasterizer?: PodRasterizer | null;
  providers?: { text: boolean; vision: boolean; image: boolean; embedding?: boolean };
  /** 리포트 금액 환산용 단가표(F-43). 없으면 호출 수·토큰만 */
  prices?: PriceTable | null;
  /** URL 수집(R-03): 헤드리스 수집기·비전 모델·허용 도메인. 없으면 503 */
  crawl?: CrawlDeps | null;
  /** 배포 때 함께 제공할 웹 빌드 폴더(apps/web/dist). 없으면 API만 */
  webDist?: string | null;
  logError?: (err: unknown) => void;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** 세션 없이 부를 수 있는 경로(접두 제외) */
const PUBLIC_ROUTES = new Set(["/api/auth/signup", "/api/auth/login", "/api/auth/check-nickname", "/api/auth/logout", "/api/config"]);

export function buildApp(deps: AppDeps): FastifyInstance {
  const { db, config } = deps;
  const auth = new AuthService(db, deps.auth ?? DEFAULT_AUTH_CONFIG);
  const app = Fastify({ bodyLimit: config.bodyLimit, trustProxy: config.trustProxy, logger: false });
  const secureCookie = config.publicOrigin.startsWith("https://");
  const cookiePath = config.basePath || "/";

  app.register(cookie);
  app.decorateRequest("user", null);

  const routePath = (req: FastifyRequest) => {
    const url = req.routeOptions.url ?? req.url.split("?")[0] ?? "";
    return config.basePath && url.startsWith(config.basePath) ? url.slice(config.basePath.length) : url;
  };

  // API 게이트 1: 상태를 바꾸는 요청은 Origin이 공개 Origin과 같아야 합니다(403).
  app.addHook("onRequest", async (req) => {
    if (SAFE_METHODS.has(req.method)) return;
    if (req.headers.origin !== config.publicOrigin) throw new AppError(403, MSG.forbiddenOrigin, "forbidden_origin");
  });

  // API 게이트 2: 세션(401). 공개 경로 외 모든 /api 경로.
  app.addHook("preHandler", async (req) => {
    const path = routePath(req);
    req.user = await auth.sessionUser(req.cookies[SESSION_COOKIE]);
    if (!PUBLIC_ROUTES.has(path) && path.startsWith("/api/") && !req.user) throw new AppError(401, MSG.unauthenticated, "unauthenticated");
  });

  app.setErrorHandler((err, _req, reply) => {
    const appErr = toAppError(err);
    if (appErr) return reply.status(appErr.status).send({ error: appErr.message, ...(appErr.code ? { code: appErr.code } : {}) });
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const where = first ? humanizePath(first.path) : "";
      return reply.status(400).send({ error: `${where}${first?.message ?? "입력이 올바르지 않습니다."}`, code: "validation" });
    }
    const e = err as { code?: string; statusCode?: number };
    if (e.code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.status(413).send({ error: MSG.bodyTooLarge, code: "body_too_large" });
    if (e.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE" || e.code === "FST_ERR_CTP_EMPTY_JSON_BODY" || e.statusCode === 400) {
      return reply.status(400).send({ error: MSG.invalidJson, code: "invalid_body" });
    }
    // 원본 오류 문자열(자격 증명이 섞일 수 있음)은 응답하지 않습니다(원칙 6).
    deps.logError?.(err);
    return reply.status(500).send({ error: MSG.internal, code: "internal" });
  });

  const serveStatic = deps.webDist ? staticFiles(deps.webDist, config.basePath) : null;
  app.setNotFoundHandler(async (req, reply) => {
    if (serveStatic && (req.method === "GET" || req.method === "HEAD")) {
      const file = await serveStatic(req.url);
      if (file) return reply.header("content-type", file.type).header("cache-control", file.cache).header("x-content-type-options", "nosniff").send(file.body);
    }
    return reply.status(404).send({ error: MSG.notFound, code: "not_found" });
  });

  const setSessionCookie = (reply: FastifyReply, token: string) =>
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "strict",
      secure: secureCookie,
      path: cookiePath,
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });

  const me = (req: FastifyRequest) => req.user!;
  const actorOf = (req: FastifyRequest) => ({ ownerId: me(req).id, actorUserId: me(req).id });
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");

  app.register(
    async (api) => {
      // ─── 인증(F-01~F-03) ───
      const authOpts = { bodyLimit: config.authBodyLimit };
      api.post("/auth/signup", authOpts, async (req, reply) => {
        const b = body(req);
        const r = await auth.signup({ nickname: str(b.nickname), password: str(b.password) }, req.ip);
        setSessionCookie(reply, r.token);
        return reply.status(201).send({ user: r.user });
      });
      api.post("/auth/login", authOpts, async (req, reply) => {
        const b = body(req);
        const r = await auth.login({ identifier: str(b.identifier), password: str(b.password) }, req.ip);
        setSessionCookie(reply, r.token);
        return { user: r.user };
      });
      api.post("/auth/check-nickname", authOpts, async (req) => auth.checkNickname(str(body(req).nickname)));
      api.post("/auth/logout", authOpts, async (req, reply) => {
        await auth.logout(req.cookies[SESSION_COOKIE]);
        reply.clearCookie(SESSION_COOKIE, { path: cookiePath });
        // 브라우저에 기억한 프로젝트·검수자 이름은 화면 코드가 지웁니다(F-03).
        return reply.status(204).send();
      });
      api.get("/auth/me", async (req) => ({ user: me(req) }));

      // ─── 설정(값은 보내지 않음) ───
      api.get("/config", async () => ({ providers: deps.providers ?? { text: !!deps.textModel, vision: false, image: false } }));

      // ─── 프리셋과 입력 안내(R-05, R-06). 화면과 서버가 같은 규칙을 씁니다 ───
      api.get("/presets", async () => ({
        personas: PERSONA_PRESETS,
        categories: PRODUCT_CATEGORIES,
        pod_types: POD_TYPES,
        copy_roles: COPY_ROLES,
        image_purposes: IMAGE_PURPOSES,
        layouts: LAYOUTS,
        locales: Object.keys(LOCALE_POLICIES),
        rubrics: RUBRIC_PRESETS.map((r) => ({ key: r.key, name: r.name, criteria: r.criteria.map((c) => c.name) })),
        field_help: FIELD_HELP,
        input_mode_note: INPUT_MODE_NOTE,
      }));

      // ─── 프로젝트(F-04, F-09) ───
      api.get("/projects", async (req) => ({ projects: await listProjects(db, me(req).id) }));
      api.post("/projects", async (req, reply) => {
        // URL 수집 초안을 확정하는 경우(R-03): 수집 기록과 고른 사진을 함께 받습니다.
        if (body(req).source !== undefined) {
          if (!deps.crawl) throw new AppError(503, "페이지 수집기를 사용할 수 없습니다.", "not_configured");
          const r = await createProjectFromCollection(db, deps.blobs, deps.crawl, me(req).id, req.body);
          return reply.status(201).send({ project: await buildProjectView(db, me(req).id, r.project.id), skipped: r.skipped });
        }
        const project = await createProject(db, me(req).id, req.body);
        return reply.status(201).send({ project: await buildProjectView(db, me(req).id, project.id) });
      });
      // ─── URL 수집(R-03): 초안만 돌려주고 프로젝트는 만들지 않습니다. 사용자당 동시에 1건 ───
      const crawling = new Set<string>();
      api.post("/sources/crawl", async (req) => {
        if (!deps.crawl) throw new AppError(503, "페이지 수집기를 사용할 수 없습니다.", "not_configured");
        const uid = me(req).id;
        if (crawling.has(uid)) throw new AppError(409, "이미 수집 중입니다. 끝난 뒤 다시 시도하세요.", "crawl_busy");
        crawling.add(uid);
        try {
          return await collectFromUrl(db, deps.crawl, uid, req.body);
        } finally {
          crawling.delete(uid);
        }
      });
      api.post("/projects/example", async (req, reply) => {
        const project = await createExampleProject(db, me(req).id);
        return reply.status(201).send({ project: await buildProjectView(db, me(req).id, project.id) });
      });
      // 설정·브리프·POD 구조(R-02, R-07, F-09, R-01). 응답은 항상 갱신된 프로젝트 뷰
      const mutation =
        (fn: (db: Db, actor: { ownerId: string; actorUserId: string }, id: string, body: unknown) => Promise<unknown>) =>
        async (req: FastifyRequest<{ Params: { id: string } }>) => {
          await fn(db, actorOf(req), req.params.id, req.body);
          return { project: await buildProjectView(db, me(req).id, req.params.id) };
        };
      api.post<{ Params: { id: string } }>("/projects/:id/settings", mutation(updateSettings));
      api.post<{ Params: { id: string } }>("/projects/:id/brief", mutation(updateBrief));
      api.post<{ Params: { id: string } }>("/projects/:id/pods", mutation(updatePods));
      api.get<{ Params: { id: string } }>("/projects/:id", async (req) => {
        const view = await buildProjectView(db, me(req).id, req.params.id); // 소유권 확인(404)이 먼저
        // 조회 시 재시작 복구(4.5): 임대가 끝난 running 작업을 waiting_retry로
        if (await recoverInterruptedJobs(db, { projectId: view.id })) return { project: await buildProjectView(db, me(req).id, view.id) };
        return { project: view };
      });
      api.get<{ Params: { id: string } }>("/projects/:id/history", async (req) => ({ events: await listHistory(db, me(req).id, req.params.id) }));

      // ─── 단계 엔진(F-10, F-18, F-29) ───
      api.post<{ Params: { id: string } }>("/projects/:id/generate", async (req, reply) => {
        const { job } = await requestGenerate(db, actorOf(req), req.params.id, req.body);
        return reply.status(202).send({ project: await buildProjectView(db, me(req).id, req.params.id), job: { id: job.id, status: job.status } });
      });
      api.post<{ Params: { id: string } }>("/projects/:id/select", async (req) => {
        const sel = await selectCandidate(db, actorOf(req), req.params.id, req.body);
        return { project: await buildProjectView(db, me(req).id, req.params.id), selection_id: sel.id };
      });
      // 피드백·라운드·편집·AI 수정 제안(F-15~F-17)
      api.post<{ Params: { id: string } }>("/projects/:id/feedback", mutation(saveFeedback));
      api.post<{ Params: { id: string } }>("/projects/:id/edit-candidate", mutation(editCandidate));
      api.get<{ Params: { id: string; stage: string } }>("/projects/:id/rounds/:stage", async (req) => {
        if (!["order", "copy", "image"].includes(req.params.stage)) throw new AppError(404, MSG.notFound, "not_found");
        return { rounds: await listRounds(db, me(req).id, req.params.id, req.params.stage as "order") };
      });
      // 제품 레퍼런스·POD 연출 레퍼런스(F-19~F-21): 업로드 요청은 8MB 한도
      const uploadOpts = { bodyLimit: config.uploadBodyLimit };
      api.post<{ Params: { id: string; pid: string } }>("/projects/:id/products/:pid/references", uploadOpts, async (req) => {
        await updateProductReferences(db, deps.blobs, actorOf(req), req.params.id, req.params.pid, req.body);
        return { project: await buildProjectView(db, me(req).id, req.params.id) };
      });
      api.post<{ Params: { id: string } }>("/projects/:id/pod-references", uploadOpts, async (req) => {
        await updatePodReferences(db, deps.blobs, actorOf(req), req.params.id, req.body);
        return { project: await buildProjectView(db, me(req).id, req.params.id) };
      });
      api.get<{ Params: { id: string; refId: string } }>("/projects/:id/references/:refId", async (req, reply) => {
        const file = await readReferenceFile(db, deps.blobs, me(req).id, req.params.id, req.params.refId);
        return reply.header("content-type", file.mime).header("cache-control", "private, max-age=3600").send(Buffer.from(file.bytes));
      });
      // 제품 특징 필드(R-04)
      const productMutation =
        (fn: (id: string, pid: string, body: unknown, actor: { ownerId: string; actorUserId: string }) => Promise<unknown>) =>
        async (req: FastifyRequest<{ Params: { id: string; pid: string } }>) => {
          const result = await fn(req.params.id, req.params.pid, req.body, actorOf(req));
          return { project: await buildProjectView(db, me(req).id, req.params.id), result };
        };
      api.post("/projects/:id/products/:pid/feature-fields", productMutation((id, pid, b, a) => proposeFeatureFields(db, deps.textModel ?? null, a, id, pid, b)));
      api.post("/projects/:id/products/:pid/features", productMutation((id, pid, b, a) => saveFeatureDraft(db, a, id, pid, b)));
      api.post("/projects/:id/products/:pid/analyze", productMutation((id, pid, b, a) => analyzeFeatures(db, deps.visionModel ?? null, deps.blobs, a, id, pid, b)));
      api.post("/projects/:id/products/:pid/confirm", productMutation((id, pid, b, a) => confirmFeatures(db, a, id, pid, b)));
      // 이미지 파이프라인(F-23, F-24, F-28)
      const jobRoute =
        (fn: (db: Db, actor: { ownerId: string; actorUserId: string }, id: string, body: unknown) => Promise<{ id: string; status: string }>) =>
        async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
          const job = await fn(db, actorOf(req), req.params.id, req.body);
          return reply.status(202).send({ project: await buildProjectView(db, me(req).id, req.params.id), job: { id: job.id, status: job.status } });
        };
      api.post<{ Params: { id: string } }>("/projects/:id/image-prompt", mutation(editImagePrompt));
      api.post<{ Params: { id: string } }>("/projects/:id/render-images", jobRoute(approveRender));
      api.post<{ Params: { id: string } }>("/projects/:id/rerender-stale", jobRoute((d, a, id) => rerenderStale(d, a, id)));
      api.post<{ Params: { id: string } }>("/projects/:id/check-image", jobRoute(recheckImage));
      api.post<{ Params: { id: string } }>("/projects/:id/regenerate-image", jobRoute(regenerateImage));
      api.get<{ Params: { id: string } }>("/projects/:id/images", async (req) => imageDetails(db, me(req).id, req.params.id));
      api.get<{ Params: { id: string; imageId: string } }>("/projects/:id/media/:imageId", async (req, reply) => {
        const file = await readImageFile(db, deps.blobs, me(req).id, req.params.id, req.params.imageId);
        return reply.header("content-type", file.mime).header("cache-control", "private, max-age=3600").send(Buffer.from(file.bytes));
      });
      // 조립(R-09~R-13)
      const srcFor = (id: string) => ({
        image: (imageId: string) => `${config.basePath}/api/projects/${id}/media/${imageId}`,
        blob: (sha: string) => `${config.basePath}/api/projects/${id}/assembly-files/${sha}`,
      });
      api.get<{ Params: { id: string } }>("/projects/:id/assembly", async (req) => ({ assembly: await assemblyView(db, me(req).id, req.params.id) }));
      api.post<{ Params: { id: string } }>("/projects/:id/assembly", { bodyLimit: config.uploadBodyLimit }, async (req) => {
        await editAssembly(db, deps.blobs, actorOf(req), req.params.id, req.body);
        return { project: await buildProjectView(db, me(req).id, req.params.id), assembly: await assemblyView(db, me(req).id, req.params.id) };
      });
      api.get<{ Params: { id: string }; Querystring: { locale?: string } }>("/projects/:id/assembly/preview", async (req) =>
        assemblyPreview(db, me(req).id, req.params.id, srcFor(req.params.id), req.query.locale),
      );
      api.post<{ Params: { id: string } }>("/projects/:id/assembly/render-free", async (req) => {
        const locale = (req.body as { locale?: string } | undefined)?.locale;
        const r = await renderFreePods(db, deps.blobs, deps.rasterizer ?? null, actorOf(req), req.params.id, locale ? { locale } : {});
        return { ...r, assembly: await assemblyView(db, me(req).id, req.params.id) };
      });
      api.post<{ Params: { id: string } }>("/projects/:id/assembly/check", async (req) => {
        const r = await aiReadabilityCheck(db, deps.blobs, deps.visionModel ?? null, deps.rasterizer ?? null, actorOf(req), req.params.id, req.body);
        return { ...r, assembly: await assemblyView(db, me(req).id, req.params.id) };
      });
      api.post<{ Params: { id: string } }>("/projects/:id/assembly/suggest", async (req) => suggestAssembly(db, deps.textModel ?? null, actorOf(req), req.params.id, req.body));
      api.post<{ Params: { id: string } }>("/projects/:id/assembly/regenerate-image", jobRoute(regenerateAssemblyImage));
      api.get<{ Params: { id: string; sha: string } }>("/projects/:id/assembly-files/:sha", async (req, reply) => {
        const file = await readAssemblyFile(db, deps.blobs, me(req).id, req.params.id, req.params.sha);
        return reply.header("content-type", file.mime).header("cache-control", "private, max-age=3600").send(file.bytes);
      });
      // 채점(R-07): 채점 기준은 계정 단위
      api.get("/rubrics", async (req) => listRubrics(db, me(req).id));
      api.post("/rubrics", async (req) => ({ ...(await saveRubric(db, me(req).id, req.body)), ...(await listRubrics(db, me(req).id)) }));
      api.get<{ Params: { id: string } }>("/projects/:id/scores", async (req) => scoresView(db, me(req).id, req.params.id));
      api.post<{ Params: { id: string } }>("/projects/:id/score", async (req) => {
        const r = await scoreTarget(db, deps.scorer ?? null, deps.blobs, deps.rasterizer ?? null, actorOf(req), req.params.id, req.body);
        return { ...r, scores: await scoresView(db, me(req).id, req.params.id) };
      });
      // 보조·운영(F-38, F-39, F-43, F-44): 조회만, AI 호출 없음
      api.get<{ Params: { id: string } }>("/projects/:id/errors", async (req) => errorLog(db, me(req).id, req.params.id));
      api.get<{ Params: { id: string } }>("/projects/:id/prompts", async (req) => promptExport(db, me(req).id, req.params.id));
      const scopeOf = (req: FastifyRequest) => {
        const id = str((req.query as Record<string, unknown>).project_id);
        return id || null;
      };
      api.get("/reports/quality", async (req) => qualityReport(db, me(req).id, { projectId: scopeOf(req), prices: deps.prices ?? null }));
      api.get("/reports/rag-ab", async (req) => ragAbReport(db, me(req).id, { projectId: scopeOf(req) }));
      // 번역(R-15)
      const localeParams = (req: FastifyRequest) => req.params as { id: string; locale: string };
      api.get<{ Params: { id: string } }>("/projects/:id/translations", async (req) => translationView(db, me(req).id, req.params.id));
      api.post("/projects/:id/translations/:locale/run", async (req, reply) => {
        const { id, locale } = localeParams(req);
        const job = await requestTranslation(db, actorOf(req), id, locale, req.body);
        return reply.status(202).send({ project: await buildProjectView(db, me(req).id, id), job: { id: job.id, status: job.status } });
      });
      api.post("/projects/:id/translations/:locale/segment", async (req) => {
        const { id, locale } = localeParams(req);
        return { ...(await fixSegment(db, actorOf(req), id, locale, req.body)), project: await buildProjectView(db, me(req).id, id) };
      });
      api.post("/projects/:id/translations/:locale/refix", async (req) => {
        const { id, locale } = localeParams(req);
        return { ...(await aiRefix(db, deps.translator ?? null, deps.verifier ?? null, actorOf(req), id, locale, req.body)), project: await buildProjectView(db, me(req).id, id) };
      });
      api.post("/projects/:id/translations/:locale/confirm", async (req) => {
        const { id, locale } = localeParams(req);
        await confirmTranslation(db, deps.blobs, actorOf(req), id, locale, req.body);
        return { project: await buildProjectView(db, me(req).id, id) };
      });
      // 경고 확인·최종 승인·내보내기(R-14, F-34, F-35)
      api.get<{ Params: { id: string } }>("/projects/:id/approval", async (req) => approvalView(db, deps.blobs, me(req).id, req.params.id));
      api.post<{ Params: { id: string } }>("/projects/:id/acknowledge", async (req) => {
        await acknowledgeWarning(db, deps.blobs, actorOf(req), req.params.id, req.body);
        return { project: await buildProjectView(db, me(req).id, req.params.id), approval: await approvalView(db, deps.blobs, me(req).id, req.params.id) };
      });
      api.post<{ Params: { id: string } }>("/projects/:id/finalize", async (req) => {
        await finalizeProject(db, deps.blobs, actorOf(req), req.params.id, req.body);
        return { project: await buildProjectView(db, me(req).id, req.params.id), approval: await approvalView(db, deps.blobs, me(req).id, req.params.id) };
      });
      api.get<{ Params: { id: string } }>("/projects/:id/export", async (req, reply) => {
        const { zip, filename } = await exportZip(db, deps.blobs, me(req).id, req.params.id);
        return reply.header("content-type", "application/zip").header("content-disposition", `attachment; filename="${filename}"`).send(Buffer.from(zip));
      });
      api.get<{ Params: { id: string } }>("/projects/:id/manifest", async (req, reply) => {
        const m = await buildManifest(db, deps.blobs, me(req).id, req.params.id);
        return reply.header("content-disposition", `attachment; filename="manifest-${req.params.id.slice(0, 8)}.json"`).send(m);
      });
      api.post<{ Params: { id: string } }>("/projects/:id/suggest-candidate", async (req) => suggestCandidate(db, deps.textModel ?? null, actorOf(req), req.params.id, req.body));
      api.post<{ Params: { id: string; jobId: string } }>("/projects/:id/jobs/:jobId/resume", async (req, reply) => {
        const job = await resumeJob(db, actorOf(req), req.params.id, req.params.jobId);
        return reply.status(202).send({ project: await buildProjectView(db, me(req).id, req.params.id), job: { id: job.id, status: job.status } });
      });
    },
    { prefix: `${config.basePath}/api` },
  );

  return app;
}
