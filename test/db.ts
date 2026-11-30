import { createDb, type DbHandle } from "@crm/db";

/** 앱 역할(권한 제한)로 테스트 DB에 연결 */
export const TEST_APP_URL = process.env.TEST_DATABASE_URL ?? "postgres://crm_app:crm_app_dev@localhost:55432/crm_test";
export const TEST_OWNER_URL = process.env.TEST_MIGRATION_DATABASE_URL ?? "postgres://crm_owner:crm_owner_dev@localhost:55432/crm_test";

export function testDb(): DbHandle {
  return createDb(TEST_APP_URL, { max: 5 });
}
export function ownerDb(): DbHandle {
  return createDb(TEST_OWNER_URL, { max: 2 });
}
