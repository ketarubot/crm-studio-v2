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
  const findTab = () => Array.from(document.querySelectorAll("button, a, [role=tab]")).find((e) => /^(제품 ?)?특장점$/.test(norm(e.textContent)));
  // 제품 상세(특장점)는 스크립트로 늦게 그려지는 경우가 많아 잠시 기다립니다(구매 페이지는 최대 8초).
  const deadline = Date.now() + (location.pathname.includes("/buy/") ? 8000 : 3000);
  let tab = findTab();
  while (!tab && Date.now() < deadline) { await wait(500); tab = findTab(); }
  if (!tab) return { scope: "page", expanded: 0 };
  const active = tab.getAttribute("aria-selected") === "true" || /(^|\\s)(active|on|selected)(\\s|$)/.test(typeof tab.className === "string" ? tab.className : "");
  if (!active) { tab.click(); await wait(800); }
  let scope = null;
  const controls = tab.getAttribute("aria-controls");
  if (controls) scope = document.getElementById(controls);
  if (!scope) {
    for (let a = tab.parentElement; a && a !== document.body; a = a.parentElement) {
      if (norm(a.textContent).length - norm(tab.textContent).length > 1000) { scope = a; break; }
    }
  }
  if (!scope) return { scope: "page", expanded: 0 };
  scope.setAttribute("data-crm-scope", "features");
  for (let i = 0; i < 20 && norm(scope.textContent).length < 3000; i++) await wait(500);
  // 접힌 내용 펼치기(최대 5번). 이동하는 링크와 리뷰 더보기는 누르지 않습니다.
  let expanded = 0;
  for (let round = 0; round < 5; round++) {
    const btn = Array.from(scope.querySelectorAll("button, [role=button], a[href^='#'], a[href^='javascript']")).find((b) => {
      const t = norm(b.textContent);
      if (b.dataset.crmClicked || t.length > 20 || /리뷰|후기|댓글/.test(t)) return false;
      if (!/(더보기|펼치기|자세히 보기|전체 보기)$/.test(t)) return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!btn) break;
    btn.dataset.crmClicked = "1";
    btn.scrollIntoView({ block: "center" });
    btn.click();
    expanded++;
    await wait(1200);
  }
  return { scope: "features", expanded };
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
    const limits = this.limits;
    let requests = 0;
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
      } catch {
        throw new CaptureError("페이지를 열 수 없습니다. 주소와 robots.txt 허용 여부를 확인하세요.");
      }
      if (!res || res.status() >= 400) throw new CaptureError(`페이지를 열 수 없습니다(HTTP ${res?.status() ?? "응답 없음"}).`);
      // 리디렉션은 브라우저가 따라가므로 최종 주소를 다시 확인합니다(로그인·다른 도메인으로 이동하면 중단).
      const finalUrl = page.url();
      if (!(await guard.allowNavigation(finalUrl)) || /\/(login|signin|account)\b/i.test(new URL(finalUrl).pathname)) {
        throw new CaptureError("허용하지 않는 주소(다른 도메인·로그인 페이지 등)로 이동해 수집을 멈췄습니다.");
      }
      await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined);
      // 본문이 채워질 때까지(최대 10초) 기다립니다. 문서가 끝나지 않아도 이미 받은 DOM으로 진행합니다.
      await page
        .waitForFunction("document.body && document.body.innerText.length > 200 && document.images.length > 0", undefined, { timeout: 10_000 })
        .catch(() => undefined);
      await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => undefined);
      let focus = (await page.evaluate(FOCUS_SCRIPT).catch(() => ({ scope: "page", expanded: 0 }))) as { scope: "features" | "page"; expanded: number };
      // 구매 페이지는 특장점(제품 상세)이 늦게 오거나 아예 안 오는 경우가 있어 새로 불러와 다시 봅니다(최대 2번).
      // 그래도 없으면 구매 정보로 초안을 만들지 않고 멈춥니다(AI 호출 전).
      const isBuyPage = /\/buy\//.test(new URL(finalUrl).pathname);
      for (let retry = 0; isBuyPage && focus.scope !== "features" && retry < 2; retry++) {
        await page.reload({ waitUntil: "commit", timeout: 20_000 }).catch(() => undefined);
        await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => undefined);
        focus = (await page.evaluate(FOCUS_SCRIPT).catch(() => ({ scope: "page", expanded: 0 }))) as typeof focus;
      }
      if (isBuyPage && focus.scope !== "features") {
        throw new CaptureError("제품 상세(특장점) 영역을 불러오지 못했습니다. 구매 정보만으로는 초안을 만들지 않습니다. 잠시 후 다시 수집하세요.");
      }
      await page.evaluate(SCROLL_SCRIPT(limits.maxScrollHeight));
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
      const raw = (await page.evaluate(EXTRACT_SCRIPT(limits.maxSections))) as {
        title: string;
        sections: import("@crm/domain").CaptureSection[];
        pageTexts: import("@crm/domain").CaptureText[];
      };
      const screenshots = new Map<number, Uint8Array>();
      for (const s of raw.sections) {
        if (s.height < 1) continue;
        const shot = await page
          .screenshot({ type: "jpeg", quality: 60, fullPage: true, clip: { x: 0, y: Math.max(0, s.top), width: 1280, height: Math.min(s.height, 2400) } })
          .catch(() => null);
        if (shot) screenshots.set(s.index, new Uint8Array(shot));
      }
      return { capture: { url, finalUrl, title: raw.title.slice(0, 300), sections: raw.sections, pageTexts: raw.pageTexts, scope: focus.scope, expanded: focus.expanded }, screenshots };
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
