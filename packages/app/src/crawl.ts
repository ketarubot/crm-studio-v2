/**
 * URL 수집(R-03): 허용 도메인·금지 경로·robots.txt를 확인하고 헤드리스 브라우저로 페이지를 렌더링한 뒤,
 * 섹션 요약과 캡처를 비전 모델에 넘겨 POD 구조·제품 초안을 만듭니다. 초안은 저장하지 않고 편집 화면을 채우는 데만 씁니다.
 * 사람이 확인·수정해 프로젝트를 만들 때(createProjectFromCollection) 고른 제품 사진만 레퍼런스로 등록합니다.
 */
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { z } from "zod";
import { schema, type Db } from "@crm/db";
import {
  CRAWL_EXTRACT_SCHEMA,
  CRAWL_LIMITS,
  CRAWLER_TOKEN,
  CrawlRuleError,
  MSG,
  PodStructureError,
  buildCrawlPrompt,
  canonicalHash,
  chunkSections,
  draftFromExtraction,
  isBlockedPath,
  isDecorativeImage,
  isPrivateAddress,
  robotsAllows,
  robotsFromResponse,
  summarizePageTexts,
  summarizeSection,
  validateCrawlUrl,
  type CrawlDraft,
  type ExtractedChunk,
  type PageCapture,
  type Robots,
} from "@crm/domain";
import { appendAudit } from "./audit.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { normalizeUpload, type NormalizedImage } from "./images.js";
import { isUuid } from "./project-tx.js";
import { CreateProjectSchema, createProject } from "./projects.js";
import { MAX_PRODUCT_REFS, storeBlob } from "./references.js";
import { ProviderError, type AiCallRecord, type BlobStore, type CaptureGuard, type PageCapturer, type PageCaptureResult, type TextModel } from "./ports.js";

export interface CrawlConfig {
  /** 페이지를 수집할 수 있는 도메인 */
  allowedHosts: string[];
  /** 제품 사진 후보를 가져올 수 있는 이미지 호스트 */
  imageHosts: string[];
  /** 정직한 User-Agent(수집기 이름과 연락 주소) */
  userAgent: string;
}

export function crawlConfigFromEnv(env: NodeJS.ProcessEnv = process.env, publicOrigin = ""): CrawlConfig {
  const list = (v: string | undefined, d: string[]) =>
    v?.trim()
      ? v
          .split(",")
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
      : d;
  return {
    allowedHosts: list(env.CRAWL_ALLOWED_HOSTS, ["www.samsung.com"]),
    imageHosts: list(env.CRAWL_IMAGE_HOSTS, ["images.samsung.com", "image-us.samsung.com"]),
    userAgent: `Mozilla/5.0 (compatible; ${CRAWLER_TOKEN}/2.0${publicOrigin ? `; +${publicOrigin}` : ""})`,
  };
}

export interface CrawlDeps {
  capturer: PageCapturer | null;
  vision: TextModel | null;
  config: CrawlConfig;
  /** 테스트에서 바꿔 끼움 */
  fetch?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
  cache?: CaptureCache;
}

/** 같은 주소는 짧게(10분) 캐시합니다(페이지 캡처만, AI 결과는 캐시하지 않음). */
export class CaptureCache {
  private readonly map = new Map<string, { at: number; value: PageCaptureResult & { robotsCheckedAt: Date; fetchedAt: Date } }>();
  constructor(
    private readonly ttlMs = CRAWL_LIMITS.cacheTtlMs,
    private readonly max = 20,
  ) {}
  get(url: string) {
    const hit = this.map.get(url);
    if (!hit) return null;
    if (Date.now() - hit.at > this.ttlMs) {
      this.map.delete(url);
      return null;
    }
    return hit.value;
  }
  set(url: string, value: PageCaptureResult & { robotsCheckedAt: Date; fetchedAt: Date }) {
    this.map.delete(url);
    this.map.set(url, { at: Date.now(), value });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
}

/** 호스트의 상위 도메인(마지막 두 단계, 예: www.samsung.com → samsung.com). co.kr 같은 2단계 국가 도메인은 세 단계 */
export function siteDomainOf(host: string): string {
  const parts = host.toLowerCase().split(".");
  const n = parts.length >= 3 && /^(co|or|go|ac|ne|com|net|org)$/.test(parts.at(-2)!) && parts.at(-1)!.length === 2 ? 3 : 2;
  return parts.slice(-n).join(".");
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** 호스트가 공용 주소로만 풀리는지(사설 IP·내부 주소 차단). 결과는 수집 1회 동안 캐시. */
function publicHostChecker(resolve: (host: string) => Promise<string[]>) {
  const cache = new Map<string, Promise<boolean>>();
  return (hostname: string): Promise<boolean> => {
    const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    let p = cache.get(host);
    if (!p) {
      p = (async () => {
        if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return false;
        if (isIP(host)) return !isPrivateAddress(host);
        try {
          const addrs = await resolve(host);
          return addrs.length > 0 && addrs.every((a) => !isPrivateAddress(a));
        } catch {
          return false;
        }
      })();
      cache.set(host, p);
    }
    return p;
  };
}

/** 본문 크기 상한을 지키며 읽습니다. 넘으면 null */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) return null;
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * 공용 주소에만 보내는 GET. 리디렉션은 직접 따라가며(최대 3번) 매번 주소를 다시 검사합니다.
 * 반환: null = 연결 실패·상한 초과
 */
async function safeGet(
  doFetch: typeof fetch,
  isPublic: (host: string) => Promise<boolean>,
  url: string,
  opts: { maxBytes: number; userAgent: string; accept: string; allow: (u: URL) => boolean },
): Promise<{ status: number; body: Buffer; contentType: string; url: string } | null> {
  let current = new URL(url);
  for (let hop = 0; hop < 4; hop++) {
    if (current.protocol !== "https:" || !opts.allow(current) || !(await isPublic(current.hostname))) return null;
    let res: Response;
    try {
      res = await doFetch(current, { redirect: "manual", headers: { "user-agent": opts.userAgent, accept: opts.accept }, signal: AbortSignal.timeout(15_000) });
    } catch {
      return null;
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel().catch(() => undefined);
      try {
        current = new URL(res.headers.get("location")!, current);
      } catch {
        return null;
      }
      continue;
    }
    const body = await readCapped(res, opts.maxBytes).catch(() => null);
    if (!body) return null;
    return { status: res.status, body, contentType: res.headers.get("content-type") ?? "", url: current.toString() };
  }
  return null;
}

/** 호스트별 robots.txt를 이번 수집 동안만 기억합니다(수집할 때마다 다시 읽음). */
function robotsReader(doFetch: typeof fetch, isPublic: (host: string) => Promise<boolean>, userAgent: string) {
  const cache = new Map<string, Promise<Robots | "disallow_all">>();
  return {
    async allows(u: URL): Promise<boolean> {
      const origin = u.origin;
      let p = cache.get(origin);
      if (!p) {
        p = (async () => {
          const r = await safeGet(doFetch, isPublic, `${origin}/robots.txt`, {
            maxBytes: CRAWL_LIMITS.robotsMaxBytes,
            userAgent,
            accept: "text/plain",
            // robots.txt의 리디렉션은 같은 사이트(서브도메인 포함) 안에서만 따라갑니다.
            allow: (x) => x.hostname === u.hostname || x.hostname.endsWith(`.${u.hostname.split(".").slice(-2).join(".")}`),
          });
          return robotsFromResponse(r ? r.status : null, r ? r.body.toString("utf8") : "");
        })();
        cache.set(origin, p);
      }
      const robots = await p;
      if (robots === "disallow_all") return false;
      return robotsAllows(robots, u.pathname + u.search);
    },
  };
}

/** 수집 결과 화면용 형태 */
export interface CollectionView {
  collection_id: string;
  url: string;
  final_url: string;
  title: string;
  fetched_at: string;
  draft: { pods: CrawlDraft["pods"]; products: CrawlDraft["products"] };
  notes: string[];
  image_candidates: ImageCandidate[];
  ai_calls: number;
}
export interface ImageCandidate {
  id: string;
  url: string;
  alt: string;
  width: number;
  height: number;
  /** AI가 그 제품의 사진으로 본 경우의 제품 키(힌트일 뿐, 사람이 고름) */
  product_key: string | null;
}

export const CrawlRequestSchema = z.object({ url: z.string().max(CRAWL_LIMITS.urlLength) });

/** 캡처를 AI 입력 크기로 줄입니다(가로 640px, 세로 1600px까지). */
async function shrinkShot(jpeg: Uint8Array): Promise<Uint8Array | null> {
  try {
    const img = sharp(jpeg).resize({ width: 640, withoutEnlargement: true });
    const { data, info } = await img.jpeg({ quality: 70 }).toBuffer({ resolveWithObject: true });
    if (info.height <= 1600) return new Uint8Array(data);
    return new Uint8Array(await sharp(data).extract({ left: 0, top: 0, width: info.width, height: 1600 }).jpeg({ quality: 70 }).toBuffer());
  } catch {
    return null;
  }
}

async function recordCalls(db: Db, ownerId: string, collectionId: string, calls: AiCallRecord[]): Promise<string[]> {
  if (!calls.length) return [];
  const rows = await db
    .insert(schema.aiCalls)
    .values(
      calls.map((c) => ({
        ownerId,
        projectId: null,
        purpose: c.purpose,
        targetKind: "source_collection",
        targetId: collectionId,
        attempt: c.attempt ?? null,
        provider: c.provider,
        model: c.model,
        promptSha256: c.promptSha256,
        responseId: c.responseId ?? null,
        usage: c.usage ?? null,
        outcome: c.outcome,
        errorCode: c.errorCode ?? null,
        durationMs: c.durationMs ?? null,
      })),
    )
    .returning({ id: schema.aiCalls.id });
  return rows.map((r) => r.id);
}

function imageCandidates(capture: PageCapture, imageHosts: string[], hints: CrawlDraft["productImages"]): ImageCandidate[] {
  const hintOf = new Map<string, string>();
  for (const [key, ids] of Object.entries(hints)) for (const id of ids) if (!hintOf.has(id)) hintOf.set(id, key);
  const seen = new Set<string>();
  const out: ImageCandidate[] = [];
  for (const s of capture.sections) {
    for (const i of s.images) {
      if (isDecorativeImage(i)) continue;
      const w = i.hidden ? i.naturalWidth : i.width;
      const h = i.hidden ? i.naturalHeight : i.height;
      if (Math.min(w, h) < CRAWL_LIMITS.candidateMinSide && !hintOf.has(i.id)) continue;
      let u: URL;
      try {
        u = new URL(i.src);
      } catch {
        continue;
      }
      if (u.protocol !== "https:" || !imageHosts.includes(u.hostname.toLowerCase())) continue;
      const key = u.origin + u.pathname;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: i.id, url: u.toString(), alt: i.alt.slice(0, 120), width: Math.round(w), height: Math.round(h), product_key: hintOf.get(i.id) ?? null });
    }
  }
  // 제품으로 지목된 사진을 앞에
  return out.sort((a, b) => Number(!!b.product_key) - Number(!!a.product_key)).slice(0, CRAWL_LIMITS.maxImageCandidates);
}

const unwrapProvider = (err: unknown): never => {
  if (err instanceof ProviderError) throw new AppError(err.kind === "rate_limited" ? 429 : 503, err.message, err.kind);
  throw err;
};

/**
 * "수집"(R-03, POST /api/sources/crawl). 요청할 때만 1회 실행합니다.
 * 1) 주소·금지 경로 검사 → 2) robots.txt(매번 다시 읽음) → 3) 렌더링·스크롤·섹션 캡처(같은 주소 10분 캐시)
 * → 4) 섹션 묶음마다 비전 모델 1회 → 5) 초안 정규화 → 6) 수집 기록 저장(계정 단위). 프로젝트는 만들지 않습니다.
 */
export async function collectFromUrl(db: Db, deps: CrawlDeps, ownerId: string, raw: unknown): Promise<CollectionView> {
  const input = CrawlRequestSchema.parse(raw);
  let url: URL;
  try {
    url = validateCrawlUrl(input.url, deps.config.allowedHosts);
  } catch (err) {
    if (err instanceof CrawlRuleError) throw badRequest(err.message);
    throw err;
  }
  if (!deps.vision) throw new AppError(503, MSG.providerNotConfigured, "not_configured");
  if (!deps.capturer) throw new AppError(503, "페이지 수집기를 사용할 수 없습니다.", "not_configured");

  const doFetch = deps.fetch ?? fetch;
  const isPublic = publicHostChecker(deps.resolve ?? defaultResolve);
  const robots = robotsReader(doFetch, isPublic, deps.config.userAgent);
  const allowedHosts = deps.config.allowedHosts.map((h) => h.toLowerCase());
  const allowPage = async (u: URL) => allowedHosts.includes(u.hostname.toLowerCase()) && !isBlockedPath(u.pathname + u.search) && (await isPublic(u.hostname)) && (await robots.allows(u));

  // 하위 요청은 수집 대상 사이트의 도메인(허용·이미지 호스트의 상위 도메인, 예: *.samsung.com)으로만 보냅니다.
  // 광고·분석 스크립트는 수집에 필요 없고, 막힌 네트워크에서는 연결이 멈춰 페이지 로딩이 끝나지 않습니다.
  const siteDomains = [...new Set([...allowedHosts, ...deps.config.imageHosts.map((h) => h.toLowerCase())].map(siteDomainOf))];
  const inSiteDomain = (host: string) => {
    const h = host.toLowerCase();
    return siteDomains.some((d) => h === d || h.endsWith(`.${d}`));
  };

  const key = url.toString();
  let captured = deps.cache?.get(key) ?? null;
  if (!captured) {
    const robotsCheckedAt = new Date();
    if (!(await isPublic(url.hostname))) throw badRequest("내부 주소로 연결되는 도메인은 수집할 수 없습니다.");
    if (!(await robots.allows(url))) throw badRequest("이 사이트의 robots.txt가 이 경로의 수집을 허용하지 않습니다.");
    const guard: CaptureGuard = {
      allowNavigation: async (u) => {
        try {
          return await allowPage(new URL(u));
        } catch {
          return false;
        }
      },
      allowRequest: async (u) => {
        try {
          const x = new URL(u);
          return (x.protocol === "https:" || x.protocol === "http:") && inSiteDomain(x.hostname) && (await isPublic(x.hostname));
        } catch {
          return false;
        }
      },
    };
    let result: PageCaptureResult;
    try {
      result = await deps.capturer.capture(key, guard, { userAgent: deps.config.userAgent });
    } catch (err) {
      // 수집기가 내는 오류 문장은 검증된 한국어(CaptureError)만 보여 주고 나머지는 일반 문장으로
      const msg = err instanceof Error && err.name === "CaptureError" ? err.message : "페이지를 수집하지 못했습니다.";
      throw new AppError(503, msg, "capture_failed");
    }
    captured = { ...result, robotsCheckedAt, fetchedAt: new Date() };
    deps.cache?.set(key, captured);
  }
  const { capture, screenshots } = captured;
  if (!capture.sections.length) throw badRequest("페이지에서 내용을 찾지 못했습니다.");

  // AI 입력: 섹션 묶음마다 요약 + 캡처
  const collectionId = randomUUID();
  const summaries = capture.sections.slice(0, CRAWL_LIMITS.maxSections).map(summarizeSection);
  const chunks = chunkSections(summaries);
  const pageText = summarizePageTexts(capture);
  const calls: AiCallRecord[] = [];
  const settled = await Promise.allSettled(
    chunks.map(async (chunk, i) => {
      const prompt = buildCrawlPrompt({ title: capture.title, url: capture.finalUrl, chunk, part: i + 1, parts: chunks.length, pageText });
      const images: { mime: string; data: Uint8Array }[] = [];
      for (const s of chunk) {
        const shot = screenshots.get(s.section);
        const small = shot ? await shrinkShot(shot) : null;
        if (small) images.push({ mime: "image/jpeg", data: small });
      }
      try {
        const out = await deps.vision!.generateJson({
          purpose: "crawl.extract",
          system: prompt.system,
          user: prompt.user,
          schemaName: "crawl_pods",
          schema: CRAWL_EXTRACT_SCHEMA as unknown as Record<string, unknown>,
          attempt: { part: i + 1, parts: chunks.length },
          images,
        });
        calls.push(...out.calls);
        return out.data as ExtractedChunk;
      } catch (err) {
        if (err instanceof ProviderError) calls.push(...err.calls);
        throw err;
      }
    }),
  );
  const callIds = await recordCalls(db, ownerId, collectionId, calls);
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (failed) unwrapProvider(failed.reason);

  let draft: CrawlDraft;
  try {
    draft = draftFromExtraction(settled.map((s) => (s as PromiseFulfilledResult<ExtractedChunk>).value));
  } catch (err) {
    if (err instanceof CrawlRuleError) throw new AppError(422, err.message, "empty_draft");
    if (err instanceof PodStructureError) throw new AppError(422, "수집 결과로 올바른 POD 구조를 만들지 못했습니다. 다시 수집하거나 직접 입력하세요.", "invalid_draft");
    throw err;
  }

  // 이미지 호스트도 robots.txt를 호스트마다 따로 확인합니다.
  const rawCandidates = imageCandidates(capture, deps.config.imageHosts, draft.productImages);
  const candidates: ImageCandidate[] = [];
  let robotsSkipped = 0;
  for (const c of rawCandidates) {
    if (await robots.allows(new URL(c.url))) candidates.push(c);
    else robotsSkipped++;
  }
  const notes = [...draft.notes];
  if (robotsSkipped) notes.push(`이미지 호스트의 robots.txt가 막은 사진 ${robotsSkipped}장은 후보에서 뺐습니다.`);
  if (capture.scope === "features") notes.push(`제품 페이지의 특장점 영역만 읽었습니다(구매 정보·리뷰·스펙 제외${capture.expanded ? `, 접힌 내용 ${capture.expanded}곳 펼침` : ""}).`);
  else if (/\/buy\//.test(new URL(capture.finalUrl).pathname)) notes.push("구매 페이지인데 특장점 영역을 찾지 못해 페이지 전체를 읽었습니다. 구매 정보 구역이 섞였으면 지우세요.");
  const videoCount = capture.sections.reduce((n, s) => n + (s.videos?.length ?? 0), 0);
  if (videoCount) notes.push(`영상 ${videoCount}개는 이메일에서 재생되지 않아 이미지 자리로 옮겼습니다. 영상 내용은 캡처에 보이지 않을 수 있습니다.`);
  if (capture.sections.length > CRAWL_LIMITS.maxSections) notes.push(`섹션이 많아 앞쪽 ${CRAWL_LIMITS.maxSections}개만 읽었습니다.`);

  const contentHash = canonicalHash({ url: capture.finalUrl, title: capture.title, sections: capture.sections, page_texts: capture.pageTexts ?? [] });
  const [row] = await db
    .insert(schema.sourceCollections)
    .values({
      id: collectionId,
      ownerId,
      url: key,
      finalUrl: capture.finalUrl,
      title: capture.title,
      fetchedAt: captured.fetchedAt,
      robotsCheckedAt: captured.robotsCheckedAt,
      contentHash,
      draft: { pods: draft.pods, products: draft.products, notes },
      imageCandidates: candidates,
      aiCallIds: callIds,
    })
    .returning();
  return {
    collection_id: row!.id,
    url: key,
    final_url: capture.finalUrl,
    title: capture.title,
    fetched_at: captured.fetchedAt.toISOString(),
    draft: { pods: draft.pods, products: draft.products },
    notes,
    image_candidates: candidates,
    ai_calls: calls.length,
  };
}

export const CreateFromCollectionSchema = CreateProjectSchema.extend({
  source: z.object({
    collection_id: z.string(),
    references: z
      .array(z.object({ image_id: z.string().max(40), product_key: z.string().max(32) }))
      .max(40)
      .default([]),
  }),
});

/**
 * 사람이 확인·수정한 수집 초안으로 프로젝트를 만듭니다(R-03 5번). 고른 사진만 제품 레퍼런스로 등록합니다(4번).
 * 사진은 수집 기록의 후보 목록에 있는 것만 받고(임의 주소 거부), 등록할 때 이미지 호스트·robots.txt·공용 주소를 다시 확인합니다.
 * 가져오지 못한 사진은 건너뛰고 알려 줍니다.
 */
export async function createProjectFromCollection(db: Db, blobs: BlobStore, deps: Pick<CrawlDeps, "config" | "fetch" | "resolve">, ownerId: string, raw: unknown) {
  const input = CreateFromCollectionSchema.parse(raw);
  const { source, ...projectInput } = input;
  if (!isUuid(source.collection_id)) throw notFound("수집 기록을 찾을 수 없습니다.");
  const [collection] = await db
    .select()
    .from(schema.sourceCollections)
    .where(and(eq(schema.sourceCollections.id, source.collection_id), eq(schema.sourceCollections.ownerId, ownerId)));
  if (!collection) throw notFound("수집 기록을 찾을 수 없습니다.");

  const candidates = collection.imageCandidates as ImageCandidate[];
  const productKeys = new Set(projectInput.products.map((p) => p.key));
  const perProduct = new Map<string, number>();
  const picks: { candidate: ImageCandidate; productKey: string }[] = [];
  const seen = new Set<string>();
  for (const r of source.references) {
    const candidate = candidates.find((c) => c.id === r.image_id);
    if (!candidate) throw badRequest("수집 결과에 없는 사진은 등록할 수 없습니다.");
    if (!productKeys.has(r.product_key)) throw badRequest("사진을 연결할 제품을 찾을 수 없습니다.");
    if (seen.has(`${r.product_key}/${r.image_id}`)) continue;
    seen.add(`${r.product_key}/${r.image_id}`);
    const n = (perProduct.get(r.product_key) ?? 0) + 1;
    if (n > MAX_PRODUCT_REFS) throw badRequest(`제품 레퍼런스는 제품마다 ${MAX_PRODUCT_REFS}장까지 올릴 수 있습니다.`);
    perProduct.set(r.product_key, n);
    picks.push({ candidate, productKey: r.product_key });
  }

  // 사진 가져오기·정규화는 트랜잭션 밖에서
  const doFetch = deps.fetch ?? fetch;
  const isPublic = publicHostChecker(deps.resolve ?? defaultResolve);
  const robots = robotsReader(doFetch, isPublic, deps.config.userAgent);
  const imageHosts = deps.config.imageHosts.map((h) => h.toLowerCase());
  const fetched: { productKey: string; name: string; img: NormalizedImage; sha: string; url: string }[] = [];
  const skipped: { image_id: string; reason: string }[] = [];
  for (const { candidate, productKey } of picks) {
    const u = new URL(candidate.url);
    if (!imageHosts.includes(u.hostname.toLowerCase())) {
      skipped.push({ image_id: candidate.id, reason: "허용하지 않는 이미지 호스트입니다." });
      continue;
    }
    if (!(await robots.allows(u))) {
      skipped.push({ image_id: candidate.id, reason: "robots.txt가 이 사진의 수집을 허용하지 않습니다." });
      continue;
    }
    const res = await safeGet(doFetch, isPublic, candidate.url, {
      maxBytes: CRAWL_LIMITS.imageMaxBytes,
      userAgent: deps.config.userAgent,
      accept: "image/jpeg,image/png,image/webp",
      allow: (x) => imageHosts.includes(x.hostname.toLowerCase()),
    });
    if (!res || res.status !== 200) {
      skipped.push({ image_id: candidate.id, reason: "사진을 내려받지 못했습니다(5MB 초과·응답 없음 포함)." });
      continue;
    }
    let img: NormalizedImage;
    try {
      img = await normalizeUpload(res.body);
    } catch (err) {
      skipped.push({ image_id: candidate.id, reason: err instanceof AppError ? err.message : "사진을 처리하지 못했습니다." });
      continue;
    }
    const stored = await blobs.put(img.bytes);
    const fileName = decodeURIComponent(u.pathname.split("/").pop() || "photo").slice(0, 80);
    fetched.push({ productKey, name: (candidate.alt || fileName).slice(0, 120) || "수집 사진", img, sha: stored.sha256, url: candidate.url });
  }

  const project = await createProject(db, ownerId, projectInput, {
    inputMode: "url",
    source: {
      url: collection.finalUrl,
      fetchedAt: collection.fetchedAt,
      robotsCheckedAt: collection.robotsCheckedAt,
      contentHash: collection.contentHash,
      aiCallIds: collection.aiCallIds,
      collectionId: collection.id,
    },
    afterInsert: async (tx, projectId, productIds) => {
      const ordinals = new Map<string, number>();
      const added: { product_key: string; sha256: string; url: string }[] = [];
      for (const f of fetched) {
        const productId = productIds.get(f.productKey)!;
        const sha = await storeBlob(tx, blobs, f.img);
        if (added.some((a) => a.product_key === f.productKey && a.sha256 === sha)) continue; // 같은 사진 중복
        const ordinal = ordinals.get(f.productKey) ?? 0;
        ordinals.set(f.productKey, ordinal + 1);
        await tx.insert(schema.productReferences).values({ projectId, productId, blobSha256: sha, name: f.name, role: "product", qualityWarnings: f.img.warnings, ordinal });
        added.push({ product_key: f.productKey, sha256: sha, url: f.url });
      }
      await appendAudit(tx, {
        projectId,
        ownerId,
        actorUserId: ownerId,
        event: "source_collected",
        payload: { kind: "url", collection_id: collection.id, url: collection.finalUrl, references: added, skipped: skipped.length },
      });
    },
  });
  return { project, skipped };
}
