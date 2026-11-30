import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "domain", include: ["packages/domain/test/**/*.test.ts", "packages/email/test/**/*.test.ts"] },
      },
      {
        test: {
          name: "integration",
          include: ["packages/db/test/**/*.test.ts", "packages/app/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
          globalSetup: ["./test/global-setup.ts"],
          // 하나의 테스트 DB를 공유하므로 파일 단위 병렬 실행을 끕니다. 테스트끼리는 사용자를 따로 만들어 데이터를 분리합니다.
          fileParallelism: false,
          testTimeout: 20000,
          hookTimeout: 30000,
        },
      },
    ],
  },
});
