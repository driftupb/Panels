import { defineConfig } from "vitest/config"
import path from "node:path"

export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: {
      "@panels/sdk": path.resolve(import.meta.dirname, "../../sdks/typescript/src/index.ts"),
      "@panels/sdk/protocol": path.resolve(import.meta.dirname, "../../sdks/typescript/src/protocol.ts"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
})
