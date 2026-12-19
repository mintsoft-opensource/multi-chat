import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // tsconfig 의 "@/..." 경로 — components 쪽 테스트가 "@/lib/..." 를 import 할 수 있게.
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    // 테스트는 한국어 문구를 기준으로 쓴다 — 시스템 언어와 무관하게 한국어로 고정한다.
    setupFiles: ["./lib/test-setup.ts"],
  },
});
