import { spawn, type ChildProcess } from "node:child_process"
import { expect, type Page } from "@playwright/test"
import path from "node:path"
import { fileURLToPath } from "node:url"

const appDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(appDir, "../../..")
const DEMO_SCRIPT = path.resolve(repoRoot, "examples/demo-robot/server.mjs")
const MCU_SCRIPT = path.resolve(repoRoot, "examples/mcu-robot/server.mjs")

export interface RunningRobot {
  id: string
  port: number
  url: string
  child: ChildProcess
  logs: string[]
  stop(): Promise<void>
}

export async function startRobot(options: {
  kind: "demo" | "mcu"
  port: number
  env?: Record<string, string>
}): Promise<RunningRobot> {
  const script = options.kind === "demo" ? DEMO_SCRIPT : MCU_SCRIPT
  const logs: string[] = []
  const child = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      PORT: String(options.port),
      HOST: "127.0.0.1",
      DISCOVERY_PORT: "47777",
      ...(options.env ?? {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout?.on("data", (chunk) => logs.push(String(chunk)))
  child.stderr?.on("data", (chunk) => logs.push(String(chunk)))
  let exited = false
  child.once("exit", () => {
    exited = true
  })

  const url = `http://127.0.0.1:${options.port}`
  const deadline = Date.now() + 12_000
  let healthy = false
  while (Date.now() < deadline) {
    if (exited) throw new Error(`Robot exited early (${script}):\n${logs.join("")}`)
    try {
      const res = await fetch(`${url}/panels/v1/info`)
      if (res.ok) {
        healthy = true
        break
      }
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!healthy) {
    child.kill("SIGKILL")
    throw new Error(`Robot did not become healthy at ${url}:\n${logs.join("")}`)
  }

  const stop = async () => {
    if (exited) return
    child.kill("SIGTERM")
    const stopDeadline = Date.now() + 3000
    while (!exited && Date.now() < stopDeadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    if (!exited) child.kill("SIGKILL")
  }

  const info = await (await fetch(`${url}/panels/v1/info`)).json()
  return { id: info.id, port: options.port, url, child, logs, stop }
}

export async function getStats(port: number): Promise<any> {
  return await (await fetch(`http://127.0.0.1:${port}/panels/v1/_test/stats`)).json()
}

export async function resetStats(port: number) {
  await fetch(`http://127.0.0.1:${port}/panels/v1/_test/reset-stats`, { method: "POST" })
}

export async function bumpAssets(port: number, extra: Record<string, unknown> = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/panels/v1/_test/bump-assets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(extra),
  })
  return await res.json()
}

export async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms))
}

/** Open the app, retrying once if Vite's dependency pre-bundling forces a reload on first visit. */
export async function openHome(page: Page) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.goto("/", { waitUntil: "domcontentloaded" })
    try {
      await expect(page.getByTestId("manual-address")).toBeVisible({ timeout: 5000 })
      return
    } catch {
      await page.waitForTimeout(400)
    }
  }
  await expect(page.getByTestId("manual-address")).toBeVisible()
}
