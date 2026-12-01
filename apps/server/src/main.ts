import { readFileSync } from "node:fs";
import { createDb } from "@crm/db";
import { CRAWL_LIMITS } from "@crm/domain";
import { CaptureCache, LocalBlobStore, OpenAiTextModel, type PriceTable, PlaywrightPageCapturer, PlaywrightRasterizer, crawlConfigFromEnv, modelFor, resolveDataDir, providerConfigFromEnv, providerStatus } from "@crm/app";
import { buildApp } from "./app.js";
import { configFromEnv } from "./config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL이 설정되지 않았습니다.");
  process.exit(1);
}
const handle = createDb(databaseUrl);
const providers = providerConfigFromEnv();
const textModel =
  providers.openai && providers.models.text ? new OpenAiTextModel({ ...providers.openai, model: providers.models.text }) : null;
const visionModel =
  providers.openai && providers.models.vision ? new OpenAiTextModel({ ...providers.openai, model: providers.models.vision }) : null;
const modelOf = (task: Parameters<typeof modelFor>[1]) => {
  const m = modelFor(providers, task);
  return providers.openai && m ? new OpenAiTextModel({ ...providers.openai, model: m }) : null;
};
// 리포트 금액 환산용 단가표(선택, F-43). 형식이 틀리면 시작하지 않습니다.
function loadPrices(): PriceTable | null {
  const file = process.env.PRICE_FILE?.trim();
  if (!file) return null;
  const parsed = JSON.parse(readFileSync(resolveDataDir(file), "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object") throw new Error("PRICE_FILE 형식이 올바르지 않습니다.");
  return parsed as PriceTable;
}
const webDist = process.env.WEB_DIST?.trim() ? resolveDataDir(process.env.WEB_DIST.trim()) : null;
const config = configFromEnv();
const app = buildApp({
  crawl: {
    capturer: new PlaywrightPageCapturer({ ...CRAWL_LIMITS, timeoutMs: CRAWL_LIMITS.pageTimeoutMs }),
    vision: visionModel,
    config: crawlConfigFromEnv(process.env, config.publicOrigin + config.basePath),
    cache: new CaptureCache(),
  },
  prices: loadPrices(),
  webDist,
  db: handle.db,
  translator: modelOf("translate"),
  scorer: modelOf("score"),
  verifier: modelOf("translate_verify"),
  textModel,
  visionModel,
  blobs: new LocalBlobStore(resolveDataDir(process.env.BLOB_DIR ?? ".data/blobs")),
  rasterizer: new PlaywrightRasterizer(),
  providers: providerStatus(providers),
  config,
  logError: (err) => console.error("[server]", (err as Error)?.name ?? "Error"),
});
const port = Number(process.env.PORT ?? 8787);
await app.listen({ port, host: "0.0.0.0" });
console.log(`서버가 ${port}번 포트에서 실행 중입니다.`);

const shutdown = async () => {
  await app.close();
  await handle.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
