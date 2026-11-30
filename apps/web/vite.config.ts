import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  // 하위 경로 배포(BASE_PATH)와 같은 접두를 씁니다.
  const base = (env.BASE_PATH || "").replace(/\/+$/, "");
  return {
    base: `${base}/`,
    plugins: [react()],
    define: { __BASE_PATH__: JSON.stringify(base) },
    server: {
      port: 5173,
      strictPort: true,
      // Origin 헤더를 바꾸지 않고 넘겨 서버의 Origin 검사(PUBLIC_ORIGIN=http://localhost:5173)를 그대로 거칩니다.
      proxy: { [`${base}/api`]: { target: "http://localhost:8787", changeOrigin: false } },
    },
  };
});
