import pg from "pg";
import { runMigrations } from "../packages/db/src/migrate.js";

export const TEST_OWNER_URL = process.env.TEST_MIGRATION_DATABASE_URL ?? "postgres://crm_owner:crm_owner_dev@localhost:55432/crm_test";

/** 테스트 DB를 비우고 마이그레이션을 다시 적용합니다(트리거가 TRUNCATE를 막으므로 스키마째 지움). */
export default async function setup() {
  const client = new pg.Client({ connectionString: TEST_OWNER_URL });
  try {
    await client.connect();
  } catch {
    throw new Error("테스트 DB에 연결할 수 없습니다. `pnpm db:up`으로 Postgres를 먼저 띄우세요.");
  }
  await client.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.query("CREATE SCHEMA public");
  await client.query("GRANT USAGE ON SCHEMA public TO crm_app");
  await client.end();
  await runMigrations(TEST_OWNER_URL);
}
