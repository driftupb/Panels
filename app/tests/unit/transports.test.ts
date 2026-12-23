import { describe, expect, it } from "vitest"
import http from "node:http"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { HttpTransport, normalizeAddress, toWebSocketUrl } from "$lib/transports/http"
import { AuthError, HttpError, RequestTimeoutError } from "$lib/transports/errors"
import { ConcurrencyLimiter } from "$lib/transports/concurrency"
import { BatchRequestError, RequestBatcher } from "$lib/transports/batcher"
import { probeAddress } from "$lib/transports/registry"

export interface MockServerState {
  info: Record<string, unknown>
  requests: { method: string; path: string; body: string; auth?: string }[]
  active: number
  peakActive: number
  delayMs: number
  unauthorized: boolean
  validToken: string
  validKey: string
  pollValues: Record<string, unknown>
  batchHandler?: (req: any) => { status: number; body?: unknown; error?: string }
}

export async function startMockRobot(overrides: Partial<MockServerState> = {}) {
  const state: MockServerState = {
    info: {
      id: "robot-mock",
      name: "Mock Robot",
      transport: "http",
      protocolVersion: 1,
      assetsVersion: "v1",
      auth: { mode: "none" },
      capabilities: { ws: false, batch: true, settings: true, declarativeOnly: false },
      limits: { maxConcurrentRequests: 2, maxTelemetryHz: 30 },
    },
    requests: [],
    active: 0,
    peakActive: 0,
    delayMs: 0,
    unauthorized: false,
    validToken: "tok-123",
    validKey: "key-123",
    pollValues: { telemetry: { value: 42 } },
    ...overrides,
  }

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks).toString("utf8")
    const url = new URL(req.url ?? "/", "http://localhost")
    const auth = req.headers.authorization
    state.requests.push({ method: req.method ?? "GET", path: url.pathname + url.search, body, auth })
    res.setHeader("content-type", "application/json")
    res.setHeader("access-control-allow-origin", "*")

    if (url.pathname === "/panels/v1/info") {
      res.end(JSON.stringify(state.info))
      return
    }
    if (url.pathname === "/panels/v1/auth/login" && req.method === "POST") {
      const parsed = JSON.parse(body || "{}")
      if (parsed.username === "admin" && parsed.password === "secret") {
        res.end(JSON.stringify({ token: state.validToken, expiresAt: Date.now() + 100000 }))
      } else {
        res.statusCode = 401
        res.end(JSON.stringify({ error: "bad credentials" }))
      }
      return
    }

    const mode = (state.info.auth as { mode: string }).mode
    const authenticated = (() => {
      if (state.unauthorized) return false
      if (mode === "none") return true
      if (mode === "key") return auth === `Bearer ${state.validKey}`
      if (mode === "account") return auth === `Bearer ${state.validToken}`
      return true
    })()
    if (!authenticated) {
      res.statusCode = 401
      res.end(JSON.stringify({ error: "unauthorized" }))
      return
    }

    if (url.pathname === "/panels/v1/settings") {
      if (req.method === "PATCH") {
        res.end(JSON.stringify({ ...JSON.parse(body || "{}"), ok: true }))
      } else {
        res.end(JSON.stringify({ speed: 50 }))
      }
      return
    }

    if (url.pathname === "/panels/v1/batch" && req.method === "POST") {
      const reqs = JSON.parse(body || "[]")
      const responses = reqs.map((r: any) => {
        if (state.batchHandler) return { id: r.id, ...state.batchHandler(r) }
        if (r.path === "/fail") return { id: r.id, status: 500, error: "boom" }
        return { id: r.id, status: 200, body: { path: r.path, method: r.method } }
      })
      res.end(JSON.stringify(responses))
      return
    }

    if (url.pathname === "/panels/v1/poll") {
      res.end(JSON.stringify({ values: state.pollValues }))
      return
    }

    if (url.pathname === "/panels/v1/slow") {
      if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs))
      res.end(JSON.stringify({ slow: true }))
      return
    }

    if (url.pathname === "/panels/v1/data" || url.pathname === "/data") {
      state.active += 1
      state.peakActive = Math.max(state.peakActive, state.active)
      if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs))
      state.active -= 1
      res.end(JSON.stringify({ ok: true, path: url.pathname, count: state.requests.length }))
      return
    }

    if (url.pathname === "/panels/v1/assets/hello.txt") {
      res.setHeader("content-type", "text/plain")
      res.end("hello asset")
      return
    }

    res.statusCode = 404
    res.end(JSON.stringify({ error: "not found" }))
  })

  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = (server.address() as AddressInfo).port
  return {
    state,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.close()
      await once(server, "close")
    },
  }
}

async function waitFor(fn: () => boolean, timeout = 3000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("waitFor timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe("ConcurrencyLimiter", () => {
  it("never exceeds maxConcurrentRequests and drains FIFO", async () => {
    const limiter = new ConcurrencyLimiter(2)
    let active = 0
    let peak = 0
    const order: number[] = []
    const tasks = Array.from({ length: 6 }, (_, i) =>
      limiter.run(async () => {
        active += 1
        peak = Math.max(peak, active)
        order.push(i)
        await new Promise((r) => setTimeout(r, 15))
        active -= 1
        return i
      }),
    )
    await Promise.all(tasks)
    expect(peak).toBeLessThanOrEqual(2)
    expect(limiter.peakCount).toBeLessThanOrEqual(2)
    expect(order).toEqual([0, 1, 2, 3, 4, 5])
    expect(limiter.activeCount).toBe(0)
  })

  it("releases slots on rejection and supports raising the limit", async () => {
    const limiter = new ConcurrencyLimiter(1)
    const failing = limiter.run(async () => {
      await new Promise((r) => setTimeout(r, 10))
      throw new Error("fail")
    })
    await expect(failing).rejects.toThrow("fail")
    expect(limiter.activeCount).toBe(0)

    let resolvers: (() => void)[] = []
    limiter.setLimit(1)
    const p1 = limiter.run(() => new Promise<void>((r) => resolvers.push(r)))
    const p2 = limiter.run(() => new Promise<void>((r) => resolvers.push(r)))
    await waitFor(() => resolvers.length === 1)
    expect(resolvers).toHaveLength(1)
    limiter.setLimit(3)
    await waitFor(() => resolvers.length === 2)
    resolvers.forEach((r) => r())
    await Promise.all([p1, p2])
  })
})

describe("RequestBatcher", () => {
  it("coalesces requests into one dispatch and deduplicates identical keys", async () => {
    const sent: any[][] = []
    const batcher = new RequestBatcher({
      windowMs: 15,
      send: async (requests) => {
        sent.push(requests)
        return requests.map((r) => ({ id: r.id, status: 200, body: { path: r.path } }))
      },
    })
    const calls = [
      batcher.enqueue({ path: "/frame", method: "GET" }),
      batcher.enqueue({ path: "/frame", method: "GET" }),
      batcher.enqueue({ path: "/frame", method: "GET" }),
      batcher.enqueue({ path: "/status" }),
      batcher.enqueue({ path: "/control", method: "POST", body: { x: 1 } }),
    ]
    const results = await Promise.all(calls)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toHaveLength(3)
    expect(batcher.batchCalls).toBe(1)
    expect(batcher.subrequestCount).toBe(3)
    expect((results[0] as any).path).toBe("/frame")
    expect((results[1] as any).path).toBe("/frame")
    expect((results[3] as any).path).toBe("/status")
  })

  it("rejects only the failing sub-request on partial errors", async () => {
    const batcher = new RequestBatcher({
      windowMs: 5,
      send: async (requests) =>
        requests.map((r) =>
          r.path === "/fail"
            ? { id: r.id, status: 500, error: "nope" }
            : { id: r.id, status: 200, body: r.path },
        ),
    })
    const ok = batcher.enqueue({ path: "/ok" })
    const bad = batcher.enqueue({ path: "/fail" })
    await expect(ok).resolves.toBe("/ok")
    await expect(bad).rejects.toBeInstanceOf(BatchRequestError)
    await expect(bad).rejects.toMatchObject({ status: 500 })
  })

  it("rejects all callers when the batch transport fails", async () => {
    const batcher = new RequestBatcher({
      windowMs: 5,
      send: async () => {
        throw new Error("offline")
      },
    })
    const a = batcher.enqueue({ path: "/a" })
    const b = batcher.enqueue({ path: "/b" })
    await expect(a).rejects.toThrow("offline")
    await expect(b).rejects.toThrow("offline")
  })
})

describe("RequestBatcher canonical keys", () => {
  it("distinguishes nested bodies and deduplicates deeply equal ones", async () => {
    const sent: any[][] = []
    const batcher = new RequestBatcher({
      windowMs: 10,
      send: async (requests) => {
        sent.push(requests)
        return requests.map((r) => ({ id: r.id, status: 200, body: r.path }))
      },
    })
    const calls = [
      batcher.enqueue({ path: "/x", method: "POST", body: { a: { x: 1 }, b: [1, 2] } }),
      batcher.enqueue({ path: "/x", method: "POST", body: { a: { y: 1 } } }),
      batcher.enqueue({ path: "/x", method: "POST", body: { b: [1, 2], a: { x: 1 } } }),
    ]
    await Promise.all(calls)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toHaveLength(2)
  })

  it("rejects malformed batch responses instead of resolving undefined", async () => {
    const batcher = new RequestBatcher({
      windowMs: 5,
      send: async (requests) => requests.map((r) => ({ id: r.id } as any)),
    })
    await expect(batcher.enqueue({ path: "/x" })).rejects.toBeInstanceOf(BatchRequestError)
  })
})

describe("HttpTransport", () => {
  it("normalizes addresses and builds ws urls", () => {
    expect(normalizeAddress("192.168.1.50:8080")).toBe("http://192.168.1.50:8080")
    expect(normalizeAddress("http://rover.local/")).toBe("http://rover.local")
    expect(normalizeAddress("https://rover.local:8443/base")).toBe("https://rover.local:8443/base")
    expect(() => normalizeAddress("  ")).toThrow()
    expect(toWebSocketUrl("http://rover.local:8080")).toBe("ws://rover.local:8080/panels/v1/ws")
    expect(toWebSocketUrl("https://rover.local")).toBe("wss://rover.local/panels/v1/ws")
  })

  it("probes and auto-detects the http transport", async () => {
    const robot = await startMockRobot()
    try {
      const transport = new HttpTransport()
      const result = await transport.probe(robot.url)
      expect(result?.transport).toBe("http")
      expect(result?.info.id).toBe("robot-mock")
      expect(await transport.probe("http://127.0.0.1:1")).toBeNull()
      const found = await probeAddress(robot.url.replace("http://", ""))
      expect(found.best?.info.name).toBe("Mock Robot")
    } finally {
      await robot.close()
    }
  })

  it("rejects invalid /info payloads during probe", async () => {
    const robot = await startMockRobot({ info: { id: "", name: "bad" } })
    try {
      const transport = new HttpTransport()
      expect(await transport.probe(robot.url)).toBeNull()
    } finally {
      await robot.close()
    }
  })

  it("supports key auth: rejects missing/wrong key and accepts bearer token", async () => {
    const robot = await startMockRobot({
      info: {
        id: "robot-key",
        name: "Key Robot",
        transport: "http",
        protocolVersion: 1,
        assetsVersion: "v1",
        auth: { mode: "key" },
        capabilities: { ws: false, batch: false, settings: true, declarativeOnly: false },
        limits: { maxConcurrentRequests: 2, maxTelemetryHz: 30 },
      },
    })
    try {
      const transport = new HttpTransport()
      const profile = {
        id: "robot-key",
        name: "Key Robot",
        lastAddress: robot.url,
        transport: "http",
        authMode: "key" as const,
      }
      await expect(transport.connect(profile, {})).rejects.toBeInstanceOf(AuthError)
      await expect(transport.connect(profile, { key: "wrong" })).rejects.toMatchObject({ kind: "key" })
      const info = await transport.connect(profile, { key: robot.state.validKey })
      expect(info.auth.mode).toBe("key")
      const settings = await transport.request<any>("/panels/v1/settings")
      expect(settings.speed).toBe(50)
      expect(robot.state.requests.at(-1)?.auth).toBe(`Bearer ${robot.state.validKey}`)
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("supports account auth: login, persist token, and clean 401 re-auth", async () => {
    const robot = await startMockRobot({
      info: {
        id: "robot-account",
        name: "Account Robot",
        transport: "http",
        protocolVersion: 1,
        assetsVersion: "v1",
        auth: { mode: "account" },
        capabilities: { ws: false, batch: false, settings: true, declarativeOnly: false },
        limits: { maxConcurrentRequests: 2, maxTelemetryHz: 30 },
      },
    })
    try {
      const transport = new HttpTransport()
      const profile = {
        id: "robot-account",
        name: "Account Robot",
        lastAddress: robot.url,
        transport: "http",
        authMode: "account" as const,
      }
      await expect(transport.connect(profile, {})).rejects.toMatchObject({ kind: "account" })
      await expect(transport.login("admin", "wrong")).rejects.toMatchObject({ kind: "account" })
      const login = await transport.login("admin", "secret")
      expect(login.token).toBe("tok-123")
      const info = await transport.connect(profile, { token: login.token })
      expect(info.auth.mode).toBe("account")
      expect((await transport.request<any>("/panels/v1/settings")).speed).toBe(50)

      // Expire the session server-side: the next call must surface a clean re-auth error.
      robot.state.unauthorized = true
      await expect(transport.request("/panels/v1/settings")).rejects.toBeInstanceOf(AuthError)
      await expect(transport.request("/panels/v1/settings")).rejects.toMatchObject({ kind: "account" })
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("falls back to throttled polling when ws is false and stops when unsubscribed", async () => {
    const robot = await startMockRobot()
    try {
      const transport = new HttpTransport()
      await transport.connect(
        {
          id: "robot-mock",
          name: "Mock",
          lastAddress: robot.url,
          transport: "http",
          authMode: "none",
        },
        {},
      )
      transport.syncClientContext({
        latencyMode: "low-bandwidth",
        visibleWidgets: ["w1"],
        activeTopics: [],
      })
      const values: unknown[] = []
      const unsub = transport.subscribe("telemetry", (v) => values.push(v))
      await waitFor(() => values.length >= 1)
      expect(values[0]).toEqual({ value: 42 })
      expect(transport.diagnostics().activeTopics).toEqual(["telemetry"])
      expect(transport.diagnostics().pollingRequests).toBeGreaterThanOrEqual(1)

      const before = transport.diagnostics().pollingRequests
      // Repeated context updates must not leak duplicate polling timers.
      for (let i = 0; i < 5; i++) {
        transport.syncClientContext({
          latencyMode: "low-bandwidth",
          visibleWidgets: ["w1"],
          activeTopics: ["telemetry"],
        })
      }
      // low-bandwidth interval is 1s: no storm of requests in the next 250ms.
      await new Promise((r) => setTimeout(r, 250))
      expect(transport.diagnostics().pollingRequests).toBe(before)

      unsub()
      await waitFor(() => transport.diagnostics().activeTopics.length === 0)
      const afterUnsub = transport.diagnostics().pollingRequests
      await new Promise((r) => setTimeout(r, 1200))
      expect(transport.diagnostics().pollingRequests).toBe(afterUnsub)
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("batches and deduplicates over POST /panels/v1/batch with partial errors", async () => {
    const robot = await startMockRobot({ delayMs: 10 })
    try {
      const transport = new HttpTransport({ batchWindowMs: 15 })
      await transport.connect(
        { id: "robot-mock", name: "Mock", lastAddress: robot.url, transport: "http", authMode: "none" },
        {},
      )
      const [a, b, c, d] = await Promise.all([
        transport.fetchBatched<any>({ path: "/frame" }),
        transport.fetchBatched<any>({ path: "/frame" }),
        transport.fetchBatched<any>({ path: "/frame" }),
        transport.fetchBatched<any>({ path: "/status" }),
      ])
      expect(a).toEqual({ path: "/frame", method: "GET" })
      expect(b).toEqual(a)
      expect(c).toEqual(a)
      expect(d).toEqual({ path: "/status", method: "GET" })
      const batchRequests = robot.state.requests.filter((r) => r.path === "/panels/v1/batch")
      expect(batchRequests).toHaveLength(1)
      const sent = JSON.parse(batchRequests[0].body)
      expect(sent).toHaveLength(2)
      expect(transport.diagnostics().batchCalls).toBe(1)
      expect(transport.diagnostics().batchSubrequestCount).toBe(2)

      await expect(
        Promise.all([transport.fetchBatched({ path: "/ok" }), transport.fetchBatched({ path: "/fail" })]),
      ).rejects.toBeInstanceOf(BatchRequestError)
      // The healthy request still resolves even when a sibling fails.
      await expect(transport.fetchBatched({ path: "/ok" })).resolves.toBeTruthy()
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("deduplicates and concurrency-limits requests when batch is unsupported", async () => {
    const robot = await startMockRobot({
      info: {
        id: "robot-mcu",
        name: "MCU",
        transport: "http",
        protocolVersion: 1,
        assetsVersion: "v1",
        auth: { mode: "none" },
        capabilities: { ws: false, batch: false, settings: true, declarativeOnly: true },
        limits: { maxConcurrentRequests: 2, maxTelemetryHz: 5 },
      },
      delayMs: 25,
    })
    try {
      const transport = new HttpTransport({ batchWindowMs: 15 })
      const info = await transport.connect(
        { id: "robot-mcu", name: "MCU", lastAddress: robot.url, transport: "http", authMode: "none" },
        {},
      )
      expect(info.limits.maxConcurrentRequests).toBe(2)
      expect(transport.limiter.max).toBe(2)

      // Three identical callers in one frame window -> exactly one network request.
      const results = await Promise.all([
        transport.fetchBatched<any>({ path: "/panels/v1/data?camera=1" }),
        transport.fetchBatched<any>({ path: "/panels/v1/data?camera=1" }),
        transport.fetchBatched<any>({ path: "/panels/v1/data?camera=1" }),
      ])
      expect(results.every((r) => r.ok)).toBe(true)
      const dataRequests = () => robot.state.requests.filter((r) => r.path.startsWith("/panels/v1/data"))
      expect(dataRequests()).toHaveLength(1)

      // Distinct requests respect maxConcurrentRequests.
      robot.state.peakActive = 0
      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          transport.fetchBatched({ path: `/panels/v1/data?n=${i}` }),
        ),
      )
      expect(robot.state.peakActive).toBeLessThanOrEqual(2)
      expect(transport.limiter.peakCount).toBeLessThanOrEqual(2)
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("downloads assets through the concurrency limiter", async () => {
    const robot = await startMockRobot()
    try {
      const transport = new HttpTransport()
      await transport.connect(
        { id: "robot-mock", name: "Mock", lastAddress: robot.url, transport: "http", authMode: "none" },
        {},
      )
      const res = await transport.fetchAsset("/panels/v1/assets/hello.txt")
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("hello asset")
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("rejects cross-origin requests and batch paths without leaking credentials", async () => {
    const robot = await startMockRobot()
    try {
      const transport = new HttpTransport()
      await transport.connect(
        { id: "robot-mock", name: "Mock", lastAddress: robot.url, transport: "http", authMode: "none" },
        { key: "should-not-leak" },
      )
      const before = robot.state.requests.length
      await expect(transport.request("https://attacker.example/steal")).rejects.toThrow(/cross-origin/i)
      await expect(transport.request("//attacker.example/steal")).rejects.toThrow(/relative/i)
      await expect(transport.fetchBatched({ path: "https://attacker.example/steal" })).rejects.toThrow(/relative/i)
      expect(robot.state.requests.length).toBe(before)
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("times out hung requests with RequestTimeoutError", async () => {
    const robot = await startMockRobot({ delayMs: 250 })
    try {
      const transport = new HttpTransport({ requestTimeoutMs: 40 })
      await transport.connect(
        { id: "robot-mock", name: "Mock", lastAddress: robot.url, transport: "http", authMode: "none" },
        {},
      )
      // connect's settings probe also hits the delayed endpoint? settings is not delayed, only /slow is.
      await expect(transport.request("/panels/v1/slow")).rejects.toBeInstanceOf(RequestTimeoutError)
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  }, 10_000)

  it("respects robot maxTelemetryHz for polling even in full latency mode", async () => {
    const robot = await startMockRobot({
      info: {
        id: "robot-slow",
        name: "Slow Poller",
        transport: "http",
        protocolVersion: 1,
        assetsVersion: "v1",
        auth: { mode: "none" },
        capabilities: { ws: false, batch: false, settings: true, declarativeOnly: true },
        limits: { maxConcurrentRequests: 2, maxTelemetryHz: 1 },
      },
    })
    try {
      const transport = new HttpTransport()
      await transport.connect(
        { id: "robot-slow", name: "Slow", lastAddress: robot.url, transport: "http", authMode: "none" },
        {},
      )
      transport.syncClientContext({ latencyMode: "full", visibleWidgets: ["w"], activeTopics: [] })
      transport.subscribe("telemetry", () => {})
      await waitFor(() => transport.diagnostics().pollingRequests >= 1)
      const before = transport.diagnostics().pollingRequests
      await new Promise((r) => setTimeout(r, 350))
      // 1 Hz robot limit => interval is 1000ms, not the 200ms full-mode base.
      expect(transport.diagnostics().pollingRequests).toBe(before)
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("treats a 401 inside a batch response as an auth error", async () => {
    const robot = await startMockRobot({
      info: {
        id: "robot-key",
        name: "Key Robot",
        transport: "http",
        protocolVersion: 1,
        assetsVersion: "v1",
        auth: { mode: "key" },
        capabilities: { ws: false, batch: true, settings: true, declarativeOnly: false },
        limits: { maxConcurrentRequests: 2, maxTelemetryHz: 30 },
      },
    })
    robot.state.batchHandler = () => ({ status: 401, error: "unauthorized" })
    try {
      const transport = new HttpTransport({ batchWindowMs: 5 })
      await transport.connect(
        { id: "robot-key", name: "Key", lastAddress: robot.url, transport: "http", authMode: "key" },
        { key: robot.state.validKey },
      )
      await expect(transport.fetchBatched({ path: "/secure" })).rejects.toBeInstanceOf(AuthError)
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })

  it("surfaces HTTP errors with status and body", async () => {
    const robot = await startMockRobot()
    try {
      const transport = new HttpTransport()
      await transport.connect(
        { id: "robot-mock", name: "Mock", lastAddress: robot.url, transport: "http", authMode: "none" },
        {},
      )
      const err = await transport.request("/missing").catch((e) => e)
      expect(err).toBeInstanceOf(HttpError)
      expect((err as HttpError).status).toBe(404)
      await transport.disconnect()
    } finally {
      await robot.close()
    }
  })
})
