import pg from "pg";
import { createDb } from "@crm/db";
import {
  GeminiImageRenderer,
  LocalBlobStore,
  resolveDataDir,
  LoopCandidateGenerator,
  OpenAiTextModel,
  OpenAiEmbedder,
  drainJobs,
  modelFor,
  geminiAuthFrom,
  providerConfigFromEnv,
  recoverInterruptedJobs,
  unconfiguredGenerator,
  unconfiguredRenderer,
} from "@crm/app";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL이 설정되지 않았습니다.");
  process.exit(1);
}
const workerId = process.env.WORKER_ID ?? `worker-${process.pid}`;
const leaseMs = 30_000;
const handle = createDb(databaseUrl);
const providers = providerConfigFromEnv();
const textModel = providers.openai && providers.models.text ? new OpenAiTextModel({ ...providers.openai, model: providers.models.text }) : null;
if (!textModel) console.log("텍스트 제공자가 설정되지 않았습니다(OPENAI_API_KEY, OPENAI_TEXT_MODEL). 생성 작업은 실패로 기록됩니다.");
const modelOf = (task: Parameters<typeof modelFor>[1]) => {
  const m = modelFor(providers, task);
  return providers.openai && m ? new OpenAiTextModel({ ...providers.openai, model: m }) : null;
};
const deps = {
  db: handle.db,
  translator: modelOf("translate"),
  scorer: modelOf("score"),
  verifier: modelOf("translate_verify"),
  // 과거 승인 검색(F-14) 임베딩. RAG를 켠 프로젝트에 과거 기록이 있는데 없으면 "제공자 미설정"으로 실패
  embedder: providers.openai && providers.models.embedding ? new OpenAiEmbedder({ ...providers.openai, model: providers.models.embedding }) : null,
  // 제공자가 없으면 몰래 대체하지 않고 실패를 그대로 알립니다(원칙 5). 이미지 제공자는 6단계에서 연결합니다.
  generator: textModel ? new LoopCandidateGenerator(textModel) : unconfiguredGenerator,
  renderer: providers.gemini ? new GeminiImageRenderer({ auth: geminiAuthFrom(providers.gemini), model: providers.gemini.model }) : unconfiguredRenderer,
  // 이미지 AI 검사는 비전 모델(OpenAI). 없으면 검사 결과가 error로 남아 최종 승인 전 확인 대상이 됩니다.
  checker: providers.openai && providers.models.vision ? new OpenAiTextModel({ ...providers.openai, model: providers.models.vision }) : null,
  blobs: new LocalBlobStore(resolveDataDir(process.env.BLOB_DIR ?? ".data/blobs")),
};
const opts = { workerId, leaseMs, logError: (err: unknown) => console.error("[worker]", (err as Error)?.name ?? "Error") };

// 재시작 복구(4.5): 이 워커가 잡고 있던 작업과 임대가 끝난 작업을 waiting_retry로
const recovered = await recoverInterruptedJobs(handle.db, { workerId });
if (recovered) console.log(`재시작 전 실행 중이던 작업 ${recovered}개를 재개 대기로 바꿨습니다.`);

let wake: (() => void) | null = null;
const listener = new pg.Client({ connectionString: databaseUrl });
await listener.connect();
await listener.query("LISTEN crm_jobs");
listener.on("notification", () => wake?.());

let running = true;
const stop = async () => {
  running = false;
  wake?.();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

console.log(`워커 ${workerId}가 작업을 기다립니다.`);
while (running) {
  await drainJobs(deps, opts);
  // 알림이 오거나 2초가 지나면 다시 확인(임대 만료 복구도 주기적으로)
  await new Promise<void>((resolve) => {
    wake = resolve;
    setTimeout(resolve, 2000);
  });
  wake = null;
  await recoverInterruptedJobs(handle.db);
}
await listener.end();
await handle.close();
