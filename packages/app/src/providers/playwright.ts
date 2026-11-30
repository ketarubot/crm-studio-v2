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
      this.browser = chromium.launch({ headless: true });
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
