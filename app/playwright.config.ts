import { defineConfig } from "@playwright/test"
import path from "node:path"
import { fileURLToPath } from "node:url"

const appDir = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    ...(process.env.PANELS_E2E_CHANNEL ? { channel: process.env.PANELS_E2E_CHANNEL } : {}),
    baseURL: "http://127.0.0.1:4273",
    viewport: { width: 1360, height: 860 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "bun run dev -- --port 4273 --strictPort",
    cwd: appDir,
    url: "http://127.0.0.1:4273/api/discover",
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      PANELS_DISCOVERY_PORT: "47777",
      PANELS_DISCOVERY_TTL_MS: "2500",
      PANELS_DISCOVERY_FORGET_MS: "30000",
    },
  },
})
