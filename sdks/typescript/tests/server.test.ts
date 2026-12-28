import { describe, expect, it } from "vitest"
import WebSocket from "ws"
import { buildBeacon, PanelsRobot, type PanelsServerOptions } from "../src/server"
import { startPanelsNodeServer } from "../src/node-server"

const baseInfo = {
  id: "sdk-robot",
  name: "SDK Robot",
  edition: "SDK Edition",
  icon: "/panels/v1/assets/icon.svg",
  transport: "http",
  protocolVersion: 1,
  assetsVersion: "v1",
  auth: { mode: "none" as const },
  capabilities: { ws: true, batch: true, settings: true, declarativeOnly: false },
  limits: { maxConcurrentRequests: 4, maxTelemetryHz: 60 },
}

const baseManifest = {
  assetsVersion: "v1",
  assets: [{ path: "/panels/v1/assets/icon.svg", kind: "icon" as const }],
  widgets: [{ id: "kpi", name: "KPI", builtin: "telemetry", config: { title: "KPI", topic: "telemetry" }, topics: ["telemetry"] }],
  navlets: [{ id: "connection", name: "Connection", builtin: "connection" }],
  templates: [{ name: "Default", widgets: [{ x: 0, y: 0, w: 4, h: 3, widgets: [{ widgetID: "kpi" }] }], navlets: [{ navletID: "connection" }] }],
  settingsSchema: {
    sections: [
      {
        id: "main",
        title: "Main",
        fields: [
          { key: "enabled", label: "Enabled", type: "boolean" as const, default: true },
          { key: "label", label: "Label", type: "string" as const, default: "robot" },
        ],
      },
    ],
  },
}

function baseOptions(overrides: Partial<PanelsServerOptions> = {}): PanelsServerOptions {
  const settings = { enabled: true, label: "robot" }
  return {
    info: baseInfo,
    manifest: baseManifest,
    settings: { values: settings },
    assets: { "icon.svg": { content: "<svg/>", contentType: "image/svg+xml", kind: "icon", sha256: "a".repeat(64) } },
    compress: { gzip: (data) => data, br: (data) => data },
    topics: { telemetry: () => ({ battery: 90 }) },
    ...overrides,
  }
}

async function waitFor(fn: () => boolean, timeout = 3000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("waitFor timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe("PanelsRobot server SDK", () => {
  it("serves info, manifest, assets with ETag/304 and gzip, and rejects traversal", async () => {
    const robot = new PanelsRobot(baseOptions())
    const info = await (await robot.handle(new Request("http://x/panels/v1/info"))).json()
    expect(info).toEqual(baseInfo)
    const manifest = await (await robot.handle(new Request("http://x/panels/v1/manifest"))).json()
    expect(manifest.assetsVersion).toBe("v1")

    const asset = await robot.handle(new Request("http://x/panels/v1/assets/icon.svg"))
    expect(asset.status).toBe(200)
    expect(asset.headers.get("etag")).toBe(`"${"a".repeat(64)}"`)
    expect(await asset.text()).toBe("<svg/>")

    const notModified = await robot.handle(
      new Request("http://x/panels/v1/assets/icon.svg", { headers: { "if-none-match": `"${"a".repeat(64)}"` } }),
    )
    expect(notModified.status).toBe(304)
    expect(robot.stats.assetNotModified).toBe(1)

    const gz = await robot.handle(
      new Request("http://x/panels/v1/assets/icon.svg", { headers: { "accept-encoding": "gzip" } }),
    )
    expect(gz.headers.get("content-encoding")).toBe("gzip")

    // Compressors may return a view into a larger pooled ArrayBuffer (as Node's
    // zlib does with Buffers); the response must still carry the exact slice.
    const backing = new Uint8Array(64)
    backing.set([0x1f, 0x8b, 0x08], 20)
    const pooled = new PanelsRobot(
      baseOptions({
        compress: {
          gzip: () => backing.subarray(20, 23),
          br: () => backing.subarray(20, 23),
        },
      }),
    )
    const pooledResponse = await pooled.handle(
      new Request("http://x/panels/v1/assets/icon.svg", { headers: { "accept-encoding": "gzip" } }),
    )
    const pooledBytes = new Uint8Array(await pooledResponse.arrayBuffer())
    expect(pooledResponse.headers.get("content-encoding")).toBe("gzip")
    expect(pooledResponse.headers.get("content-length")).toBe("3")
    expect([...pooledBytes]).toEqual([0x1f, 0x8b, 0x08])

    const bad = await robot.handle(new Request("http://x/panels/v1/assets/..%2Fsecret"))
    expect(bad.status).toBe(400)
    const missing = await robot.handle(new Request("http://x/panels/v1/assets/nope.svg"))
    expect(missing.status).toBe(404)
  })

  it("handles settings GET/PATCH and batch isolation with 405 when disabled", async () => {
    const robot = new PanelsRobot(
      baseOptions({
        routes: [
          {
            path: "/panels/v1/status",
            method: "GET",
            handler: () => ({ status: 200, body: { ok: true } }),
          },
          {
            path: "/panels/v1/actions/*",
            method: "POST",
            handler: ({ path }) => ({ status: 200, body: { action: path.split("/").pop() } }),
          },
          {
            path: "/panels/v1/actions/fail",
            method: "POST",
            handler: () => ({ status: 422, body: { error: "nope" } }),
          },
        ],
      }),
    )
    const patch = await robot.handle(
      new Request("http://x/panels/v1/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "new", unknown: 1 }),
      }),
    )
    expect(await patch.json()).toEqual({ enabled: true, label: "new" })
    expect(robot.stats.settingsUpdates).toBe(1)

    const batch = await robot.handle(
      new Request("http://x/panels/v1/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([
          { id: "a", path: "/panels/v1/status" },
          { id: "b", path: "/panels/v1/settings", method: "PATCH", body: { enabled: false } },
          { id: "c", path: "/panels/v1/actions/fail", method: "POST" },
          { id: "d", path: "/panels/v1/missing" },
        ]),
      }),
    )
    const responses = await batch.json()
    expect(responses).toEqual([
      { id: "a", status: 200, body: { ok: true } },
      { id: "b", status: 200, body: { enabled: false, label: "new" } },
      { id: "c", status: 422, error: "nope", body: { error: "nope" } },
      { id: "d", status: 404, error: "batch target not found: /panels/v1/missing" },
    ])
    expect(robot.stats.batchCalls).toBe(1)
    expect(robot.stats.batchSubrequestCount).toBe(4)
    expect(robot.stats.batchPaths).toEqual([
      ["/panels/v1/status", "/panels/v1/settings", "/panels/v1/actions/fail", "/panels/v1/missing"],
    ])

    const mcu = new PanelsRobot(
      baseOptions({
        info: { ...baseInfo, id: "mcu", capabilities: { ...baseInfo.capabilities, batch: false, ws: false } },
      }),
    )
    const disabled = await mcu.handle(
      new Request("http://x/panels/v1/batch", { method: "POST", body: "[]" }),
    )
    expect(disabled.status).toBe(405)
    expect(mcu.stats.batchAttempts).toBe(1)
  })

  it("supports key and account auth (login, invalid credentials, token expiry)", async () => {
    const keyRobot = new PanelsRobot(
      baseOptions({
        info: { ...baseInfo, auth: { mode: "key" } },
        auth: { key: "secret" },
      }),
    )
    expect((await keyRobot.handle(new Request("http://x/panels/v1/manifest"))).status).toBe(401)
    const ok = await keyRobot.handle(
      new Request("http://x/panels/v1/manifest", { headers: { authorization: "Bearer secret" } }),
    )
    expect(ok.status).toBe(200)
    expect(keyRobot.stats.authFailures).toBe(1)

    const account = new PanelsRobot(
      baseOptions({
        info: { ...baseInfo, auth: { mode: "account" } },
        auth: { username: "admin", password: "pw" },
      }),
    )
    const bad = await account.handle(
      new Request("http://x/panels/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ username: "admin", password: "wrong" }),
      }),
    )
    expect(bad.status).toBe(401)
    const login = await account.handle(
      new Request("http://x/panels/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ username: "admin", password: "pw" }),
      }),
    )
    const { token } = await login.json()
    expect(token).toMatch(/^[a-f0-9]+$/)
    const settings = await account.handle(
      new Request("http://x/panels/v1/settings", { headers: { authorization: `Bearer ${token}` } }),
    )
    expect(settings.status).toBe(200)
    account.expireTokens()
    const expired = await account.handle(
      new Request("http://x/panels/v1/settings", { headers: { authorization: `Bearer ${token}` } }),
    )
    expect(expired.status).toBe(401)
  })

  it("polls/publishes and validates publish bodies", async () => {
    const published: unknown[] = []
    const robot = new PanelsRobot(
      baseOptions({
        onPublish: (topic, payload) => published.push({ topic, payload }),
      }),
    )
    const poll = await robot.handle(new Request("http://x/panels/v1/poll?topics=telemetry,unknown"))
    expect(await poll.json()).toEqual({ values: { telemetry: { battery: 90 } } })
    const pub = await robot.handle(
      new Request("http://x/panels/v1/publish", {
        method: "POST",
        body: JSON.stringify({ topic: "control", payload: { speed: 1 } }),
      }),
    )
    expect(pub.status).toBe(200)
    expect(published).toEqual([{ topic: "control", payload: { speed: 1 } }])
    expect(robot.stats.publishes).toBe(1)
    const bad = await robot.handle(new Request("http://x/panels/v1/publish", { method: "POST", body: "{}" }))
    expect(bad.status).toBe(400)
  })

  it("streams WS events respecting subscriptions, context, client auth and settings changes", async () => {
    const server = await startPanelsNodeServer({
      ...baseOptions({
        info: { ...baseInfo, auth: { mode: "key" } },
        auth: { key: "ws-key" },
      }),
      port: 0,
      discovery: { enabled: false },
    })
    try {
      const ws = new WebSocket(`${server.url.replace("http", "ws")}/panels/v1/ws`)
      const frames: any[] = []
      const firstClosed = new Promise<void>((resolve) => ws.on("close", () => resolve()))
      ws.on("message", (raw) => frames.push(JSON.parse(String(raw))))
      await onceOpen(ws)
      ws.send(JSON.stringify({ type: "subscribe", topic: "telemetry" }))
      await waitFor(() => frames.some((f) => f.type === "error"))
      expect(frames.at(-1)).toEqual({ type: "error", message: "unauthorized" })
      await firstClosed
      expect(robotStats(server.robot).authFailures).toBeGreaterThanOrEqual(1)

      const ws2 = new WebSocket(`${server.url.replace("http", "ws")}/panels/v1/ws`)
      const frames2: any[] = []
      ws2.on("message", (raw) => frames2.push(JSON.parse(String(raw))))
      await onceOpen(ws2)
      ws2.send(JSON.stringify({ type: "auth", key: "ws-key" }))
      ws2.send(JSON.stringify({ type: "subscribe", topic: "telemetry" }))
      await waitFor(() => frames2.some((f) => f.type === "subscribed"))
      ws2.send(
        JSON.stringify({
          type: "client.context",
          context: { latencyMode: "full", visibleWidgets: [], activeTopics: ["telemetry"] },
        }),
      )
      await waitFor(() => server.robot.stats.contextUpdates === 1)
      server.robot.emitEvent("telemetry", { battery: 77 }, { throttle: false })
      await waitFor(() => frames2.some((f) => f.type === "event"))
      expect(frames2.find((f) => f.type === "event").payload).toEqual({ battery: 77 })

      // context no longer includes telemetry -> no more events
      ws2.send(
        JSON.stringify({
          type: "client.context",
          context: { latencyMode: "full", visibleWidgets: [], activeTopics: [] },
        }),
      )
      await waitFor(() => server.robot.stats.contextUpdates === 2)
      const before = frames2.filter((f) => f.type === "event").length
      server.robot.emitEvent("telemetry", { battery: 60 }, { throttle: false })
      await new Promise((r) => setTimeout(r, 50))
      expect(frames2.filter((f) => f.type === "event")).toHaveLength(before)

      // publish from WS fans out to subscribers and triggers hook
      const settingsPatch = await fetch(`${server.url}/panels/v1/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: "Bearer ws-key" },
        body: JSON.stringify({ label: "pushed" }),
      })
      expect(settingsPatch.status).toBe(200)
      await waitFor(() => frames2.some((f) => f.type === "settings.changed"))
      expect(frames2.find((f) => f.type === "settings.changed").settings.label).toBe("pushed")
      ws2.close()
      await waitFor(() => server.robot.statsSnapshot().wsClientsOpen === 0)
      expect(buildBeacon(baseInfo, { port: 1234, host: "127.0.0.1", ttlMs: 2000 })).toMatchObject({
        t: "panels.beacon",
        id: "sdk-robot",
        port: 1234,
        ttlMs: 2000,
        auth: { mode: "none" },
      })
    } finally {
      await server.close()
    }
  })
})

function robotStats(robot: PanelsRobot) {
  return robot.stats
}

function onceOpen(ws: WebSocket) {
  return new Promise<void>((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) return resolve()
    ws.once("open", () => resolve())
    ws.once("error", reject)
  })
}
