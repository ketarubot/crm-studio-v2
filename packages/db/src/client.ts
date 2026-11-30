import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema>;
/** 트랜잭션 안에서도 같은 API를 쓰도록 Db와 Tx를 하나로 다룹니다. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export interface DbHandle {
  db: Db;
  pool: pg.Pool;
  close(): Promise<void>;
}

export function createDb(connectionString: string, opts: { max?: number } = {}): DbHandle {
  // 모든 시각은 UTC로 다룹니다(세션 시간대 고정).
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10, options: "-c TimeZone=UTC" });
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}
