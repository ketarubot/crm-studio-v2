import type { Browser } from "playwright";
import type { PodRasterizer } from "../ports.js";

/**
 * Playwright(Chromium)로 HTML을 그립니다. 네트워크 요청은 모두 막습니다(입력 HTML은 data URL만 씀).
 * 브라우저는 처음 쓸 때 띄우고 재사용합니다.
 */
export class PlaywrightRasterizer implements PodRasterizer {
  private browser: Promise<Browser> | null = null;

  private async getBrowser(): Promise<Browser> {
    if (!this.browser) {
      const { chromium } = await import("playwright");
      // 실행에 실패하면 다음 요청에서 다시 시도하도록 기억하지 않습니다.
      this.browser = chromium.launch({ headless: true }).catch((err: unknown) => {
        this.browser = null;
        throw err;
      });
    }
    return this.browser;
  }

  async rasterize(html: string, width: number, scale: number) {
    const browser = await this.getBrowser();
    const page = await browser.newPage({ viewport: { width, height: 200 }, deviceScaleFactor: scale });
    try {
      await page.route("**/*", (route) => (route.request().url().startsWith("data:") ? route.continue() : route.abort()));
      await page.setContent(html, { waitUntil: "load" });
      const box = await page.locator("body").boundingBox();
      const height = Math.ceil(box?.height ?? 200);
      await page.setViewportSize({ width, height: Math.max(1, height) });
      const png = await page.screenshot({ fullPage: true, type: "png" });
      return { png: new Uint8Array(png), width: width * scale, height: height * scale };
    } finally {
      await page.close();
    }
  }

  async close() {
    if (this.browser) await (await this.browser).close();
    this.browser = null;
  }
}

/** 문서 준비 상태를 페이지 안에서 직접 기다립니다(상한을 넘으면 그대로 진행). */
async function waitReady(page: import("playwright").Page, state: "interactive" | "complete", timeout: number) {
  const cond = state === "complete" ? "document.readyState === 'complete'" : "document.readyState !== 'loading'";
  await page.waitForFunction(cond, undefined, { timeout, polling: 250 }).catch(() => undefined);
}

/** 수집 실패(사용자에게 보여 줄 검증된 문장) */
export class CaptureError extends Error {
  override name = "CaptureError";
}

export const EXTRACT_SCRIPT = (maxSections: number) => `(() => {
  const vw = window.innerWidth;
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { top: r.top + window.scrollY, height: r.height, width: r.width, left: r.left, right: r.right }; };
  const hidden = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return true;
    const r = el.getBoundingClientRect();
    return r.width < 1 || r.height < 1 || r.right <= 0 || r.left >= vw;
  };
  const skip = (el) => {
    const tag = el.tagName.toLowerCase();
    if (["header", "footer", "nav", "script", "style", "noscript", "template", "svg", "link", "meta"].includes(tag)) return true;
    const role = el.getAttribute("role");
    if (role && ["banner", "contentinfo", "navigation"].includes(role)) return true;
    const idc = (el.id + " " + (typeof el.className === "string" ? el.className : "")).toLowerCase();
    return /(^|[\\s_-])(gnb|lnb|header|footer|breadcrumb|cookie|floating)/.test(idc);
  };
  const bigKids = (el) => Array.from(el.children).filter((c) => { if (skip(c)) return false; const r = rectOf(c); return r.height >= 100 && r.width >= vw * 0.5; });
  let root = document.querySelector("[data-crm-scope]") || document.querySelector("main") || document.querySelector("#content") || document.body;
  for (let i = 0; i < 10; i++) { const kids = bigKids(root); if (kids.length === 1) root = kids[0]; else break; }
  let sections = bigKids(root);
  if (sections.length === 0) sections = [root];
  // 너무 긴 섹션(화면 2.5개 이상)은 안쪽 큰 블록으로 다시 나눕니다(한 자식만 있으면 내려가며 찾음).
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    const next = [];
    for (const sec of sections) {
      if (rectOf(sec).height < window.innerHeight * 2.5) { next.push(sec); continue; }
      let inner = sec;
      let kids = bigKids(inner);
      for (let d = 0; d < 8 && kids.length === 1; d++) { inner = kids[0]; kids = bigKids(inner); }
      if (kids.length >= 2) { next.push(...kids); changed = true; } else next.push(sec);
    }
    sections = next;
    if (!changed) break;
  }
  sections = sections.slice(0, ${maxSections});
  const abs = (src) => { try { return new URL(src, location.href).href; } catch { return ""; } };
  const out = sections.map((sec, index) => {
    sec.setAttribute("data-crm-sec", String(index));
    const r = rectOf(sec);
    const texts = [];
    const seen = new Set();
    const walker = document.createTreeWalker(sec, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const el = n.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (el.closest("script,style,noscript,template,svg")) continue;
      let blocked = false;
      for (let a = el; a && a !== sec; a = a.parentElement) if (skip(a)) { blocked = true; break; }
      if (blocked) continue;
      const own = Array.from(el.childNodes).filter((c) => c.nodeType === 3).map((c) => c.textContent).join(" ").replace(/\\s+/g, " ").trim();
      if (!own) continue;
      const cs = getComputedStyle(el);
      texts.push({ tag: el.tagName.toLowerCase(), text: own.slice(0, 600), size: parseFloat(cs.fontSize) || 0, bold: Number(cs.fontWeight) >= 600, hidden: hidden(el) });
      if (texts.length >= 200) break;
    }
    const images = [];
    let k = 0;
    // 통이미지로 만든 이벤트 페이지는 섹션 자체가 img입니다.
    const imgs = sec.tagName === "IMG" ? [sec] : Array.from(sec.querySelectorAll("img"));
    for (const img of imgs) {
      if (images.length >= 80) break;
      const src = img.currentSrc || img.src || img.getAttribute("data-src") || img.getAttribute("data-lazy-src") || "";
      if (!src || src.startsWith("data:")) continue;
      const b = img.getBoundingClientRect();
      images.push({ id: "s" + index + "i" + k++, src: abs(src), alt: img.alt || "", width: b.width, height: b.height, naturalWidth: img.naturalWidth || 0, naturalHeight: img.naturalHeight || 0, hidden: hidden(img) });
    }
    const boxes = Array.from(sec.querySelectorAll("div,section,a,li,span")).slice(0, 3000);
    for (const el of boxes) {
      if (images.length >= 80) break;
      const m = /url\\(["']?([^"')]+)["']?\\)/.exec(getComputedStyle(el).backgroundImage || "");
      if (!m || m[1].startsWith("data:")) continue;
      const b = el.getBoundingClientRect();
      if (Math.min(b.width, b.height) < 120) continue;
      images.push({ id: "s" + index + "i" + k++, src: abs(m[1]), alt: el.getAttribute("aria-label") || "", width: b.width, height: b.height, naturalWidth: 0, naturalHeight: 0, hidden: hidden(el) });
    }
    const interactive = [];
    if (sec.querySelector("canvas")) interactive.push("canvas");
    if (sec.querySelector("iframe")) interactive.push("iframe");
    if (sec.querySelector("input[type=range]")) interactive.push("range");
    if (sec.querySelector("form, select, textarea, input:not([type=hidden]):not([type=checkbox]):not([type=radio])")) interactive.push("form");
    const carousels = sec.querySelectorAll('.swiper, .swiper-container, .slick-slider, [class*="carousel"], [role="tablist"]').length;
    // 영상: 이메일에서 재생되지 않고 헤드리스 브라우저는 mp4를 그리지 못하므로 자리(크기)만 알려 줍니다.
    const videos = (sec.tagName === "VIDEO" ? [sec] : Array.from(sec.querySelectorAll("video"))).slice(0, 20).map((v) => {
      const b = v.getBoundingClientRect();
      return { width: b.width, height: b.height, hidden: hidden(v), poster: v.poster ? abs(v.poster) : "" };
    });
    for (const v of videos) {
      if (v.poster && images.length < 80) images.push({ id: "s" + index + "i" + k++, src: v.poster, alt: "영상 포스터", width: v.width, height: v.height, naturalWidth: 0, naturalHeight: 0, hidden: v.hidden });
    }
    return { index, top: r.top, height: r.height, texts, images, videos: videos.map(({ poster, ...v }) => v), interactive, carousels };
  });
  // 섹션 밖 문구: 통이미지 페이지의 접근성용 숨은 텍스트(.blind 등)나 섹션 사이 문구. 이미지 속 원문일 수 있습니다.
  const scope = document.querySelector("[data-crm-scope]") || document.querySelector("main") || document.body;
  const pageTexts = [];
  const seenEl = new Set();
  const pw = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  let m;
  while ((m = pw.nextNode())) {
    const el = m.parentElement;
    if (!el || seenEl.has(el)) continue;
    seenEl.add(el);
    if (sections.some((sec) => sec.contains(el))) continue;
    if (el.closest("script,style,noscript,template,svg")) continue;
    let blocked = false;
    for (let a = el; a && a !== document.body; a = a.parentElement) if (skip(a)) { blocked = true; break; }
    if (blocked) continue;
    const own = Array.from(el.childNodes).filter((c) => c.nodeType === 3).map((c) => c.textContent).join(" ").replace(/\\s+/g, " ").trim();
    if (!own) continue;
    const cs = getComputedStyle(el);
    pageTexts.push({ tag: el.tagName.toLowerCase(), text: own.slice(0, 600), size: parseFloat(cs.fontSize) || 0, bold: Number(cs.fontWeight) >= 600, hidden: hidden(el) });
    if (pageTexts.length >= 600) break;
  }
  return { title: document.title || "", sections: out, pageTexts };
})()`;

/**
 * 수집 범위 정하기: "특장점" 탭이 있으면(제품 구매 페이지) 그 탭의 내용만 수집합니다.
 * 탭을 열고, 범위 안의 "제품정보 더보기"·"펼치기" 같은 버튼을 눌러 접힌 내용을 펼칩니다(링크 이동은 누르지 않음).
 * 범위 요소에 data-crm-scope를 붙여 두면 스크롤·추출이 그 안만 봅니다.
 */
export const FOCUS_SCRIPT = `(async () => {
  const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // "특장점" 탭과 그 내용 패널 찾기. 위쪽 요소로 거슬러 올라가며 범위를 넓히지 않습니다
  // (상단 고정 메뉴의 "특장점" 버튼처럼 패널이 없는 것을 고르면 페이지 전체가 범위가 되기 때문).
  // 패널: aria-controls 대상 → 바로 다음 형제 요소(삼성닷컴 li > button + div.tab_con) → #앵커 대상.
  const bodyLen = norm(document.body.textContent).length || 1;
  const panelOf = (tab) => {
    const ctrl = tab.getAttribute("aria-controls");
    const byCtrl = ctrl ? document.getElementById(ctrl) : null;
    const href = tab.getAttribute("href") || "";
    const byHref = href.startsWith("#") && href.length > 1 ? document.getElementById(href.slice(1)) : null;
    for (const panel of [byCtrl, tab.nextElementSibling, byHref]) {
      if (!panel || panel.contains(tab)) continue;
      const len = norm(panel.textContent).length;
      // 내용이 있고(200자 이상), 페이지 대부분을 덮지 않는 패널만(구매 정보까지 포함하는 큰 묶음 제외)
      if (len >= 200 && len < bodyLen * 0.6) return panel;
    }
    return null;
  };
  const findTab = () => {
    for (const e of Array.from(document.querySelectorAll("button, a, [role=tab]"))) {
      if (!/^(제품 ?)?특장점$/.test(norm(e.textContent))) continue;
      const panel = panelOf(e);
      if (panel) return { tab: e, panel };
    }
    return null;
  };
  // 제품 상세(특장점)는 스크립트로 늦게 그려지는 경우가 많아 잠시 기다립니다(구매 페이지는 최대 8초).
  const deadline = Date.now() + (location.pathname.includes("/buy/") ? 8000 : 3000);
  let found = findTab();
  while (!found && Date.now() < deadline) { await wait(500); found = findTab(); }
  if (!found) return { scope: "page", expanded: 0 };
  const tab = found.tab;
  const active = tab.getAttribute("aria-selected") === "true" || /(^|\\s)(active|on|selected)(\\s|$)/.test(typeof tab.className === "string" ? tab.className : "");
  if (!active) { tab.click(); await wait(800); }
  const scope = panelOf(tab) || found.panel;
  scope.setAttribute("data-crm-scope", "features");
  // 특장점 본문은 조각조각 늦게 들어옵니다. 글자 수가 1.5초 동안 그대로일 때까지(최대 10초) 기다립니다.
  const settle = async (limitMs) => {
    const until = Date.now() + limitMs;
    let last = -1;
    let stableSince = Date.now();
    while (Date.now() < until) {
      const len = scope.textContent.length;
      if (len !== last) { last = len; stableSince = Date.now(); }
      else if (len >= 3000 && Date.now() - stableSince >= 1500) return;
      await wait(300);
    }
  };
  await settle(10000);
  // 접힌 내용 펼치기(최대 5번). 이동하는 링크와 리뷰 더보기는 누르지 않습니다.
  let expanded = 0;
  const findMore = () =>
    Array.from(scope.querySelectorAll("button, [role=button], a[href^='#'], a[href^='javascript']")).find((b) => {
      const t = norm(b.textContent);
      if (b.dataset.crmClicked || t.length > 20 || /리뷰|후기|댓글/.test(t)) return false;
      if (!/(더보기|펼치기|자세히 보기|전체 보기)$/.test(t)) return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  // 특장점 내용과 "더보기"는 화면에 들어와야 불러오는 경우가 많습니다. 범위로 스크롤해 내려가며 최대 8초 찾습니다.
  scope.scrollIntoView({ block: "start" });
  await wait(600);
  for (let i = 0; i < 16 && !findMore(); i++) {
    const bottom = scope.getBoundingClientRect().bottom;
    if (bottom > window.innerHeight) window.scrollBy(0, Math.floor(window.innerHeight * 0.8));
    await wait(500);
  }
  for (let round = 0; round < 5; round++) {
    const btn = findMore();
    if (!btn) break;
    btn.dataset.crmClicked = "1";
    btn.scrollIntoView({ block: "center" });
    btn.click();
    expanded++;
    await wait(1200);
  }
  // 버튼이 없거나(페이지 스크립트가 늦게 돎) 눌러도 그대로면, 세로로 잘린 상자(높이 고정 + 넘침 숨김)를 직접 펼칩니다.
  // 내용은 이미 문서 안에 있습니다. 가로로 넘치는 캐러셀이나 작은 말줄임(높이 300px 미만)은 건드리지 않습니다.
  let unclipped = 0;
  for (const el of Array.from(scope.querySelectorAll("*")).slice(0, 5000)) {
    if (el.clientHeight < 300 || el.scrollHeight <= el.clientHeight + 100) continue;
    const cs = getComputedStyle(el);
    if (cs.overflowY !== "hidden" && cs.overflow !== "hidden") continue;
    el.style.setProperty("height", "auto", "important");
    el.style.setProperty("max-height", "none", "important");
    el.style.setProperty("overflow", "visible", "important");
    unclipped++;
  }
  if (unclipped) await settle(4000);
  return { scope: "features", expanded: expanded + unclipped };
})()`;

export const SCROLL_SCRIPT = (maxHeight: number) => `(async () => {
  let y = 0;
  const scope = document.querySelector("[data-crm-scope]");
  for (let i = 0; i < 200; i++) {
    const end = scope ? scope.getBoundingClientRect().bottom + window.scrollY : document.documentElement.scrollHeight;
    const h = Math.min(end, ${maxHeight});
    y += Math.floor(window.innerHeight * 0.8);
    window.scrollTo(0, y);
    await new Promise((r) => setTimeout(r, 250));
    if (y >= h) break;
  }
  window.scrollTo(0, 0);
  await new Promise((r) => setTimeout(r, 300));
})()`;

/**
 * URL 수집(R-03): 페이지를 렌더링하고 끝까지 스크롤해 lazy 로딩 이미지와 스크립트로 채워지는 내용까지 받은 뒤
 * 섹션별 DOM 요약과 캡처를 만듭니다. 모든 요청은 guard를 거치고(허용 도메인·robots.txt·공용 주소),
 * 요청 수·응답 크기·시간에 상한을 둡니다. 서비스 워커·다운로드·미디어·글꼴은 받지 않습니다.
 */
export class PlaywrightPageCapturer {
  private browser: Promise<Browser> | null = null;

  constructor(
    private readonly limits: { timeoutMs: number; maxRequests: number; maxBytes: number; maxScrollHeight: number; maxSections: number },
  ) {}

  private async getBrowser(): Promise<Browser> {
    if (!this.browser) {
      const { chromium } = await import("playwright");
      // 실행에 실패하면 다음 요청에서 다시 시도하도록 기억하지 않습니다.
      this.browser = chromium.launch({ headless: true }).catch((err: unknown) => {
        this.browser = null;
        throw err;
      });
    }
    return this.browser;
  }

  async capture(url: string, guard: import("../ports.js").CaptureGuard, opts: { userAgent: string }): Promise<import("../ports.js").PageCaptureResult> {
    const browser = await this.getBrowser();
    const context = await browser.newContext({
      userAgent: opts.userAgent,
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 1,
      locale: "ko-KR",
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    // 삼성닷컴 스크립트는 navigator.platform이 Linux면 안드로이드로 보고 앱 로그인(intent://)·모바일 경로로 갈라져
    // 특장점 본문을 일부만 불러옵니다(서버 컨테이너가 Linux). 데스크톱 화면을 받도록 platform만 데스크톱 값으로 둡니다.
    // User-Agent는 그대로 수집기 이름을 밝힙니다.
    // 문자열로 넘깁니다(함수로 넘기면 tsx 변환이 넣는 보조 함수 때문에 브라우저에서 조용히 실패할 수 있음).
    await context.addInitScript({ content: `Object.defineProperty(Navigator.prototype, "platform", { get: () => "Win32" });` });
    const limits = this.limits;
    let requests = 0;
    // 단계별 경과 시간(ms, 진단용. 화면에는 보이지 않음)
    const started = Date.now();
    const timings: Record<string, number> = {};
    const mark = (k: string) => (timings[k] = Date.now() - started);
    let bytes = 0;
    let over = false;
    const timer = setTimeout(() => void context.close().catch(() => undefined), limits.timeoutMs);
    try {
      const page = await context.newPage();
      await context.route("**/*", async (route) => {
        const req = route.request();
        const u = req.url();
        if (u.startsWith("data:") || u.startsWith("blob:")) return route.continue();
        if (over || ++requests > limits.maxRequests || !/^https?:\/\//i.test(u)) return route.abort();
        if (["media", "font", "websocket", "eventsource", "manifest"].includes(req.resourceType())) return route.abort();
        let ok = false;
        try {
          const isTop = req.isNavigationRequest() && req.frame() === page.mainFrame();
          ok = isTop ? await guard.allowNavigation(u) : await guard.allowRequest(u);
        } catch {
          ok = false;
        }
        return ok ? route.continue() : route.abort();
      });
      page.on("response", (res) => {
        const len = Number(res.headers()["content-length"] ?? 0);
        if (Number.isFinite(len)) bytes += len;
        if (bytes > limits.maxBytes) over = true;
      });

      let res;
      try {
        // 응답이 오기 시작하면(commit) 진행합니다. 일부 네트워크에서는 막힌 하위 요청 때문에
        // DOMContentLoaded가 수십 초 늦어지므로, 아래에서 상한을 두고 기다린 뒤 그대로 읽습니다.
        res = await page.goto(url, { waitUntil: "commit", timeout: 20_000 });
        mark("commit");
      } catch {
        throw new CaptureError("페이지를 열 수 없습니다. 주소와 robots.txt 허용 여부를 확인하세요.");
      }
      if (!res || res.status() >= 400) throw new CaptureError(`페이지를 열 수 없습니다(HTTP ${res?.status() ?? "응답 없음"}).`);
      // 리디렉션은 브라우저가 따라가므로 최종 주소를 다시 확인합니다(로그인·다른 도메인으로 이동하면 중단).
      const finalUrl = page.url();
      if (!(await guard.allowNavigation(finalUrl)) || /\/(login|signin|account)\b/i.test(new URL(finalUrl).pathname)) {
        throw new CaptureError("허용하지 않는 주소(다른 도메인·로그인 페이지 등)로 이동해 수집을 멈췄습니다.");
      }
      // Playwright의 로딩 이벤트(waitForLoadState)는 쓰지 않습니다. 페이지가 intent:// 같은 주소로 이동을 시도하면
      // (수집기가 막음) 그 이동의 이벤트를 기다리느라 문서가 다 불러진 뒤에도 상한까지 멈추기 때문입니다.
      // 대신 문서 안의 readyState를 직접 봅니다.
      await waitReady(page, "interactive", 15_000);
      // 본문이 채워질 때까지(최대 10초) 기다립니다. 문서가 끝나지 않아도 이미 받은 DOM으로 진행합니다.
      await page
        .waitForFunction("document.body && document.body.innerText.length > 200 && document.images.length > 0", undefined, { timeout: 10_000 })
        .catch(() => undefined);
      await waitReady(page, "complete", 5_000);
      mark("loaded");
      let focus = (await page.evaluate(FOCUS_SCRIPT).catch(() => ({ scope: "page", expanded: 0 }))) as { scope: "features" | "page"; expanded: number };
      // 구매 페이지는 특장점(제품 상세)이 늦게 오거나 아예 안 오는 경우가 있어 새로 불러와 다시 봅니다(최대 2번).
      // 그래도 없으면 구매 정보로 초안을 만들지 않고 멈춥니다(AI 호출 전).
      const isBuyPage = /\/buy\//.test(new URL(finalUrl).pathname);
      for (let retry = 0; isBuyPage && focus.scope !== "features" && retry < 2; retry++) {
        await page.reload({ waitUntil: "commit", timeout: 20_000 }).catch(() => undefined);
        await waitReady(page, "interactive", 10_000);
        focus = (await page.evaluate(FOCUS_SCRIPT).catch(() => ({ scope: "page", expanded: 0 }))) as typeof focus;
      }
      if (isBuyPage && focus.scope !== "features") {
        throw new CaptureError("제품 상세(특장점) 영역을 불러오지 못했습니다. 구매 정보만으로는 초안을 만들지 않습니다. 잠시 후 다시 수집하세요.");
      }
      mark("focus");
      await page.evaluate(SCROLL_SCRIPT(limits.maxScrollHeight));
      mark("scroll");
      // 스크롤로 불러온 lazy 이미지가 끝날 시간을 잠깐 줍니다(networkidle은 위와 같은 이유로 쓰지 않음).
      await page.waitForTimeout(1_500);
      const raw = (await page.evaluate(EXTRACT_SCRIPT(limits.maxSections))) as {
        title: string;
        sections: import("@crm/domain").CaptureSection[];
        pageTexts: import("@crm/domain").CaptureText[];
      };
      mark("extract");
      const screenshots = new Map<number, Uint8Array>();
      // 섹션 요소 단위로 찍습니다(페이지 전체를 다시 그리는 fullPage 캡처보다 훨씬 빠름). 섹션마다 5초 상한.
      for (const s of raw.sections) {
        if (s.height < 1) continue;
        const shot = await page
          .locator(`[data-crm-sec="${s.index}"]`)
          .screenshot({ type: "jpeg", quality: 60, timeout: 5_000, animations: "disabled" })
          .catch(() => null);
        if (shot) screenshots.set(s.index, new Uint8Array(shot));
      }
      mark("screenshots");
      timings.requests = requests;
      timings.mbytes = Math.round(bytes / 1e6);
      timings.over = over ? 1 : 0;
      timings.platform = (await page.evaluate("navigator.platform === 'Win32' ? 1 : 0").catch(() => -1)) as number;
      return {
        capture: { url, finalUrl, title: raw.title.slice(0, 300), sections: raw.sections, pageTexts: raw.pageTexts, scope: focus.scope, expanded: focus.expanded, timings },
        screenshots,
      };
    } catch (err) {
      if (err instanceof CaptureError) throw err;
      throw new CaptureError("페이지를 수집하지 못했습니다. 시간·요청 수 상한을 넘었거나 페이지가 응답하지 않습니다.");
    } finally {
      clearTimeout(timer);
      await context.close().catch(() => undefined);
    }
  }

  async close() {
    if (this.browser) await (await this.browser).close();
    this.browser = null;
  }
}
