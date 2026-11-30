import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "./client.js";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

/** 마이그레이션은 테이블 소유 역할(MIGRATION_DATABASE_URL)로 실행합니다. */
export async function runMigrations(ownerConnectionString: string): Promise<void> {
  const handle = createDb(ownerConnectionString, { max: 1 });
  try {
    await migrate(handle.db, { migrationsFolder: MIGRATIONS_DIR });
  } finally {
    await handle.close();
  }
}
