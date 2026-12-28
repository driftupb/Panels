import { defineConfig } from "vitest/config"
import path from "node:path"

export default defineConfig({
  root: path.resolve(import.meta.dirname),
  resolve: {
    alias: {
      "@panels/sdk": path.resolve(import.meta.dirname, "../sdks/typescript/src/index.ts"),
      "@panels/sdk/protocol": path.resolve(import.meta.dirname, "../sdks/typescript/src/protocol.ts"),
      "$lib": path.resolve(import.meta.dirname, "src/lib"),
      "@panels/client": path.resolve(import.meta.dirname, "../clients/typescript/src/index.ts"),
    },
  },
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
})
