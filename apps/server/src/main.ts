import { createDb } from "@crm/db";
import { LocalBlobStore, OpenAiTextModel, PlaywrightRasterizer, resolveDataDir, providerConfigFromEnv, providerStatus } from "@crm/app";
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
const app = buildApp({
  db: handle.db,
  textModel,
  visionModel,
  blobs: new LocalBlobStore(resolveDataDir(process.env.BLOB_DIR ?? ".data/blobs")),
  rasterizer: new PlaywrightRasterizer(),
  providers: providerStatus(providers),
  config: configFromEnv(),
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
