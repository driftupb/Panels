import {
  assertValidInfo,
  isCompatibleProtocol,
  validateWsFrame,
  type AuthCredentials,
  type BatchRequest,
  type BatchResponse,
  type ClientContext,
  type RobotInfo,
  type RobotProbeResult,
  type SavedRobotProfile,
  type SettingValue,
  type TransportAdapter,
  type TransportEvent,
} from "@panels/sdk"
import { ConcurrencyLimiter } from "./concurrency.ts"
import { RequestBatcher, type BatchItem } from "./batcher.ts"
import { AuthError, HttpError, NetworkError, RequestTimeoutError } from "./errors.ts"

interface PollResponse {
  values?: Record<string, unknown>
}

const POLL_INTERVALS: Record<ClientContext["latencyMode"], number> = {
  full: 200,
  balanced: 500,
  "low-bandwidth": 1000,
  minimal: 2500,
}

export interface PanelsClientOptions {
  fetchImpl?: typeof fetch
  WebSocketImpl?: typeof WebSocket
  probeTimeoutMs?: number
  requestTimeoutMs?: number
  batchWindowMs?: number
}

export function normalizeAddress(address: string): string {
  let value = address.trim()
  if (!value) throw new Error("Address is required")
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`
  const url = new URL(value)
  url.hash = ""
  url.search = ""
  let pathname = url.pathname.replace(/\/+$/, "")
  return `${url.protocol}//${url.host}${pathname}`
}

export function toWebSocketUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/panels/v1/ws`
  // Credentials are sent in an `auth` frame after the socket opens, never in the URL query.
  return url.toString()
}

export class PanelsClient implements TransportAdapter {
  readonly id = "http"
  private fetchImpl: typeof fetch
  private WebSocketImpl: typeof WebSocket | undefined
  private probeTimeoutMs: number
  private requestTimeoutMs: number
  private batchWindowMs: number
  private authPaused = false

  baseUrl = ""
  info: RobotInfo | null = null
  credentials: AuthCredentials = {}
  limiter = new ConcurrencyLimiter(6)
  batcher: RequestBatcher

  private ws: WebSocket | null = null
  private wsOpen = false
  private wsIntentionalClose = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private listeners = new Map<string, Set<(payload: unknown) => void>>()
  private eventListeners = new Set<(event: TransportEvent) => void>()
  private context: ClientContext = {
    latencyMode: "full",
    visibleWidgets: [],
    activeTopics: [],
  }
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private pollRunning = false
  private syncScheduled = false
  pollingRequests = 0
  batchRequests = 0

  constructor(options: PanelsClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.WebSocketImpl = options.WebSocketImpl ?? (globalThis.WebSocket as typeof WebSocket | undefined)
    this.probeTimeoutMs = options.probeTimeoutMs ?? 3000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15000
    this.batchWindowMs = options.batchWindowMs ?? 16
    this.batcher = new RequestBatcher({
      windowMs: this.batchWindowMs,
      send: (requests) => this.dispatchBatch(requests),
    })
  }

  async probe(address: string): Promise<RobotProbeResult | null> {
    let baseUrl: string
    try {
      baseUrl = normalizeAddress(address)
    } catch {
      return null
    }
    const started = performance.now()
    try {
      const response = await this.fetchImpl(`${baseUrl}/panels/v1/info`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      })
      if (!response.ok) return null
      const data = await response.json()
      const info = assertValidInfo(data)
      if (info.transport !== this.id) return null
      return {
        transport: this.id,
        baseUrl,
        info,
        latencyMs: Math.round(performance.now() - started),
      }
    } catch {
      return null
    }
  }

  async connect(profile: SavedRobotProfile, credentials: AuthCredentials): Promise<RobotInfo> {
    const baseUrl = normalizeAddress(profile.lastAddress)
    this.baseUrl = baseUrl
    this.credentials = { ...credentials }
    this.wsIntentionalClose = false
    this.authPaused = false

    const probe = await this.probe(baseUrl)
    if (!probe) throw new NetworkError(`No Panels robot answered at ${baseUrl}`)
    const info = probe.info
    if (!isCompatibleProtocol(info)) {
      throw new Error(
        `Robot speaks Panels protocol v${info.protocolVersion}; this app supports v1`,
      )
    }
    this.info = info
    this.limiter.setLimit(info.limits.maxConcurrentRequests)

    if (info.auth.mode === "key" && !credentials.key) {
      throw new AuthError("key", "This robot requires an API key")
    }
    if (info.auth.mode === "account" && !credentials.token) {
      throw new AuthError("account", "This robot requires an account login")
    }

    if (info.auth.mode !== "none") {
      await this.verifyCredentials()
    }

    this.context = {
      latencyMode: this.context.latencyMode,
      overrides: this.context.overrides,
      visibleWidgets: [],
      activeTopics: [],
    }
    if (info.capabilities.ws && this.WebSocketImpl) this.openWebSocket()
    return info
  }

  private async verifyCredentials() {
    try {
      // Settings or manifest are auth-protected; a 401 here triggers a clean re-auth prompt.
      await this.rawRequest("/panels/v1/settings", undefined, false)
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        throw new AuthError(this.info?.auth.mode === "account" ? "account" : "key", "Credentials rejected", 401)
      }
      // A robot without settings may return 404/405; that still proves auth passed.
      if (error instanceof HttpError && (error.status === 404 || error.status === 405)) return
      throw error
    }
  }

  async login(username: string, password: string): Promise<{ token: string; expiresAt?: number }> {
    if (!this.baseUrl) throw new Error("Not connected")
    const response = await this.fetchImpl(`${this.baseUrl}/panels/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(5000),
    })
    if (response.status === 401 || response.status === 403) {
      throw new AuthError("account", "Invalid username or password", response.status)
    }
    if (!response.ok) throw new HttpError(response.status, await safeBody(response))
    const data = (await response.json()) as { token?: string; expiresAt?: number }
    if (!data.token) throw new Error("Login response did not include a token")
    this.credentials.token = data.token
    this.authPaused = false
    return { token: data.token, expiresAt: data.expiresAt }
  }

  async disconnect(): Promise<void> {
    this.wsIntentionalClose = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.stopPolling()
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // ignore
      }
      this.ws = null
    }
    const wasConnected = this.wsOpen
    this.wsOpen = false
    this.listeners.clear()
    this.context = { ...this.context, activeTopics: [], visibleWidgets: [] }
    this.info = null
    this.credentials = {}
    this.baseUrl = ""
    if (wasConnected) this.emit({ type: "connection", state: "disconnected" })
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {}
    const mode = this.info?.auth.mode ?? "none"
    if (mode === "key" && this.credentials.key) {
      headers.authorization = `Bearer ${this.credentials.key}`
    } else if (mode === "account" && this.credentials.token) {
      headers.authorization = `Bearer ${this.credentials.token}`
    } else if (!mode && this.credentials.key) {
      headers.authorization = `Bearer ${this.credentials.key}`
    }
    return headers
  }

  private resolveRobotUrl(path: string): string {
    if (!path || path.startsWith("//")) {
      throw new Error("Request path must be a robot-relative path")
    }
    if (/^https?:\/\//i.test(path)) {
      let sameOrigin = false
      try {
        sameOrigin = new URL(path).origin === new URL(this.baseUrl).origin
      } catch {
        sameOrigin = false
      }
      if (!sameOrigin) throw new Error("Refusing cross-origin robot request")
      return path
    }
    if (!path.startsWith("/")) throw new Error("Request path must start with /")
    return `${this.baseUrl}${path}`
  }

  private async fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.requestTimeoutMs)
    const external = init?.signal
    const onExternalAbort = () => controller.abort()
    external?.addEventListener("abort", onExternalAbort, { once: true })
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal })
    } catch (error) {
      if (timedOut) throw new RequestTimeoutError(this.requestTimeoutMs)
      throw error
    } finally {
      clearTimeout(timer)
      external?.removeEventListener("abort", onExternalAbort)
    }
  }

  private async rawRequest<T = unknown>(
    path: string,
    init?: RequestInit,
    useLimiter = true,
  ): Promise<T> {
    const url = this.resolveRobotUrl(path)
    const run = async () => {
      const headers = new Headers(init?.headers)
      for (const [k, v] of Object.entries(this.authHeaders())) headers.set(k, v)
      if (!headers.has("accept")) headers.set("accept", "application/json")
      const response = await this.fetchWithTimeout(url, { ...init, headers })
      if (response.status === 401) {
        const mode = this.info?.auth.mode
        if (mode && mode !== "none") {
          this.notifyUnauthorized(mode)
          throw new AuthError(mode, `${mode === "account" ? "Session expired, log in again" : "API key rejected"}`, 401)
        }
        throw new HttpError(401, await safeBody(response), "Unauthorized")
      }
      if (!response.ok) {
        const body = await safeBody(response)
        throw new HttpError(response.status, body)
      }
      if (response.status === 204) return undefined as T
      const type = response.headers.get("content-type") ?? ""
      if (type.includes("application/json")) return (await response.json()) as T
      const text = await response.text()
      try {
        return JSON.parse(text) as T
      } catch {
        return text as T
      }
    }
    return useLimiter ? this.limiter.run(run) : run()
  }

  request<T = unknown>(path: string, init?: RequestInit): Promise<T> {
    return this.rawRequest<T>(path, init)
  }

  fetchBatched<T = unknown>(req: Omit<BatchRequest, "id">): Promise<T> {
    if (!req.path || !req.path.startsWith("/") || req.path.startsWith("//")) {
      return Promise.reject(new Error("Batch request path must be robot-relative"))
    }
    return this.batcher.enqueue<T>(req)
  }

  private async dispatchBatch(requests: BatchItem[]): Promise<BatchResponse[]> {
    if (this.info?.capabilities.batch) {
      const payload = requests.map((r) => ({
        id: r.id,
        method: r.method ?? "GET",
        path: r.path,
        body: r.body,
      }))
      this.batchRequests += 1
      const response = await this.limiter.run(async () => {
        const res = await this.fetchWithTimeout(`${this.baseUrl}/panels/v1/batch`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...this.authHeaders(),
          },
          body: JSON.stringify(payload),
        })
        if (res.status === 401) {
          const mode = this.info?.auth.mode
          if (mode && mode !== "none") {
            this.notifyUnauthorized(mode)
            throw new AuthError(mode, "Credentials rejected", 401)
          }
          throw new HttpError(401, await safeBody(res), "Unauthorized")
        }
        if (!res.ok) throw new HttpError(res.status, await safeBody(res))
        return (await res.json()) as BatchResponse[]
      })
      if (Array.isArray(response)) {
        const unauthorized = response.find((item) => item?.status === 401)
        if (unauthorized) {
          const mode = this.info?.auth.mode
          if (mode && mode !== "none") {
            this.notifyUnauthorized(mode)
            throw new AuthError(mode, "Credentials rejected", 401)
          }
        }
      }
      return Array.isArray(response)
        ? response.map((item, index) => ({ ...item, id: item.id ?? payload[index]?.id }))
        : []
    }

    // Fallback for robots without batching: deduplicated, concurrency-limited individual dispatch.
    return Promise.all(
      requests.map(async (req) => {
        try {
          const method = req.method ?? "GET"
          const init: RequestInit = { method }
          if (req.body !== undefined && method !== "GET") {
            init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body)
            init.headers = { "content-type": "application/json" }
          }
          const body = await this.request(req.path, init)
          return { id: req.id, status: 200, body } satisfies BatchResponse
        } catch (error) {
          const status = error instanceof HttpError ? error.status : error instanceof AuthError ? 401 : 500
          if (error instanceof AuthError) throw error
          return {
            id: req.id,
            status,
            error: error instanceof Error ? error.message : String(error),
            body: error instanceof HttpError ? error.body : undefined,
          } satisfies BatchResponse
        }
      }),
    )
  }

  fetchAsset(path: string, init?: RequestInit): Promise<Response> {
    const url = path.startsWith("http") ? path : `${this.baseUrl}${path}`
    let sameOrigin = true
    try {
      sameOrigin = new URL(url).origin === new URL(this.baseUrl).origin
    } catch {
      sameOrigin = true
    }
    return this.limiter.run(async () => {
      const headers = new Headers(init?.headers)
      // Never leak robot credentials to an external CDN/assetsBaseUrl host.
      if (sameOrigin) {
        for (const [k, v] of Object.entries(this.authHeaders())) headers.set(k, v)
      }
      const response = await this.fetchWithTimeout(url, { ...init, headers })
      if (response.status === 401) {
        const mode = this.info?.auth.mode
        if (mode && mode !== "none") {
          this.notifyUnauthorized(mode)
          throw new AuthError(mode, "Credentials rejected", 401)
        }
      }
      const buffer = response.status === 304 ? null : await response.arrayBuffer()
      return new Response(buffer, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    })
  }

  subscribe(topic: string, handler: (payload: unknown) => void): () => void {
    let handlers = this.listeners.get(topic)
    const isNew = !handlers
    if (!handlers) {
      handlers = new Set()
      this.listeners.set(topic, handlers)
    }
    handlers.add(handler)

    if (isNew) {
      if (this.wsOpen) this.sendWs({ type: "subscribe", topic })
      if (!this.usesWebSocket() && !this.authPaused) {
        this.ensurePolling()
        void this.pollOnce()
      }
      this.scheduleContextSync()
    }

    let active = true
    return () => {
      if (!active) return
      active = false
      const set = this.listeners.get(topic)
      if (!set) return
      set.delete(handler)
      if (set.size === 0) {
        this.listeners.delete(topic)
        if (this.wsOpen) this.sendWs({ type: "unsubscribe", topic })
        if (!this.usesWebSocket()) {
          if (this.listeners.size === 0) this.stopPolling()
          else this.ensurePolling()
        }
        this.scheduleContextSync()
      }
    }
  }

  async publish(topic: string, payload?: unknown): Promise<void> {
    if (this.wsOpen && this.usesWebSocket()) {
      this.sendWs({ type: "publish", topic, payload })
      return
    }
    await this.request("/panels/v1/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic, payload }),
    })
  }

  private usesWebSocket(): boolean {
    return Boolean(this.info?.capabilities.ws && this.WebSocketImpl)
  }

  private openWebSocket() {
    if (!this.WebSocketImpl || !this.baseUrl) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    let ws: WebSocket
    try {
      ws = new this.WebSocketImpl(toWebSocketUrl(this.baseUrl))
    } catch {
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      if (this.ws !== ws) return
      this.wsOpen = true
      this.reconnectAttempt = 0
      const mode = this.info?.auth.mode ?? "none"
      if (mode === "key" && this.credentials.key) {
        this.sendWs({ type: "auth", key: this.credentials.key })
      } else if (mode === "account" && this.credentials.token) {
        this.sendWs({ type: "auth", token: this.credentials.token })
      }
      this.sendWs({ type: "client.context", context: this.buildContext() })
      for (const topic of this.listeners.keys()) this.sendWs({ type: "subscribe", topic })
      this.emit({ type: "connection", state: "connected" })
    }
    ws.onmessage = (event: MessageEvent) => {
      if (this.ws !== ws) return
      this.handleWsMessage(event.data)
    }
    ws.onclose = (event?: CloseEvent) => {
      if (this.ws !== ws) return
      this.wsOpen = false
      this.ws = null
      if (this.wsIntentionalClose || this.authPaused) return
      if (event && (event.code === 4401 || event.code === 1008)) {
        const mode = this.info?.auth.mode
        if (mode && mode !== "none") {
          this.notifyUnauthorized(mode)
          return
        }
      }
      this.emit({ type: "connection", state: "reconnecting" })
      this.scheduleReconnect()
    }
    ws.onerror = () => {
      // onclose follows and handles reconnection.
    }
  }

  private scheduleReconnect() {
    if (this.wsIntentionalClose || this.authPaused || !this.baseUrl) return
    if (this.reconnectTimer) return
    const delay = Math.min(5000, 250 * 2 ** Math.min(this.reconnectAttempt, 4))
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.wsIntentionalClose && this.baseUrl) this.openWebSocket()
    }, delay)
  }

  private sendWs(frame: Record<string, unknown>) {
    if (!this.ws || this.ws.readyState !== 1) return
    try {
      this.ws.send(JSON.stringify(frame))
    } catch {
      // The close handler will reconnect.
    }
  }

  private handleWsMessage(raw: unknown) {
    let frame: Record<string, unknown>
    try {
      frame = JSON.parse(String(raw))
    } catch {
      return
    }
    if (!validateWsFrame(frame).valid) return
    if (frame.type === "error" && /unauthor|auth|token|key/i.test(String(frame.message ?? ""))) {
      const mode = this.info?.auth.mode
      if (mode && mode !== "none") {
        this.authPaused = true
        this.stopPolling()
        this.emit({ type: "auth.required", kind: mode })
        return
      }
    }
    switch (frame.type) {
      case "event": {
        const handlers = this.listeners.get(String(frame.topic))
        if (handlers) for (const handler of handlers) handler(frame.payload)
        break
      }
      case "assets.changed":
        this.emit({ type: "assets.changed", assetsVersion: String(frame.assetsVersion) })
        break
      case "settings.changed":
        this.emit({
          type: "settings.changed",
          settings: (frame.settings ?? {}) as Record<string, SettingValue>,
        })
        break
      case "notification":
        this.emit({
          type: "notification",
          message: String(frame.message),
          level: (frame.level as "info" | "warning" | "error") ?? "info",
        })
        break
      case "error":
        this.emit({
          type: "notification",
          message: String(frame.message ?? "Robot error"),
          level: "error",
        })
        break
    }
  }

  private buildContext(): ClientContext {
    const activeTopics = [...this.listeners.keys()]
    this.context = { ...this.context, activeTopics }
    return this.context
  }

  private scheduleContextSync() {
    if (this.syncScheduled) return
    this.syncScheduled = true
    queueMicrotask(() => {
      this.syncScheduled = false
      if (!this.info) return
      this.syncClientContext(this.buildContext())
    })
  }

  syncClientContext(ctx: ClientContext) {
    this.context = {
      latencyMode: ctx.latencyMode,
      overrides: ctx.overrides,
      visibleWidgets: [...ctx.visibleWidgets],
      activeTopics: ctx.activeTopics,
    }
    if (this.wsOpen && this.usesWebSocket()) {
      this.sendWs({ type: "client.context", context: this.context })
    }
    if (!this.usesWebSocket() && this.listeners.size > 0) {
      // Always clear the pending timer before re-arming, otherwise repeated
      // context updates create duplicate polling loops.
      this.stopPolling()
      if (!this.authPaused) this.ensurePolling()
    }
  }

  private pollInterval(): number {
    const base = POLL_INTERVALS[this.context.latencyMode] ?? POLL_INTERVALS.full
    const robotMaxHz = this.info?.limits.maxTelemetryHz
    const overrideHz = this.context.overrides?.maxTelemetryHz
    let effectiveMaxHz = Infinity
    if (typeof robotMaxHz === "number" && robotMaxHz > 0) effectiveMaxHz = robotMaxHz
    if (typeof overrideHz === "number" && overrideHz > 0) {
      effectiveMaxHz = Math.min(effectiveMaxHz, overrideHz)
    }
    if (!Number.isFinite(effectiveMaxHz)) return base
    return Math.max(base, Math.ceil(1000 / Math.max(0.001, effectiveMaxHz)))
  }

  private ensurePolling() {
    if (this.authPaused || this.pollTimer !== null || !this.info || this.usesWebSocket()) return
    this.pollTimer = setTimeout(() => void this.pollLoop(), this.pollInterval())
  }

  private stopPolling(clearTimer = true) {
    if (clearTimer && this.pollTimer !== null) clearTimeout(this.pollTimer)
    this.pollTimer = null
  }

  private async pollLoop() {
    this.pollTimer = null
    if (!this.info || this.listeners.size === 0) return
    await this.pollOnce()
    if (this.info && this.listeners.size > 0 && !this.usesWebSocket()) {
      this.pollTimer = setTimeout(() => void this.pollLoop(), this.pollInterval())
    }
  }

  private async pollOnce() {
    if (this.pollRunning || this.listeners.size === 0) return
    this.pollRunning = true
    this.pollingRequests += 1
    try {
      const topics = [...this.listeners.keys()]
      const query = encodeURIComponent(topics.join(","))
      const data = await this.request<PollResponse>(`/panels/v1/poll?topics=${query}`)
      const values = data?.values ?? {}
      for (const [topic, payload] of Object.entries(values)) {
        const handlers = this.listeners.get(topic)
        if (handlers) for (const handler of handlers) handler(payload)
      }
    } catch {
      // Transient polling failures are retried on the next tick.
    } finally {
      this.pollRunning = false
    }
  }

  private notifyUnauthorized(mode: "key" | "account" | "none") {
    if (mode === "none") return
    this.authPaused = true
    this.stopPolling()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      this.wsIntentionalClose = true
      try {
        this.ws.close()
      } catch {
        // ignore
      }
      this.ws = null
      this.wsOpen = false
    }
    this.emit({ type: "auth.required", kind: mode })
  }

  onEvent(handler: (event: TransportEvent) => void): () => void {
    this.eventListeners.add(handler)
    return () => this.eventListeners.delete(handler)
  }

  private emit(event: TransportEvent) {
    for (const handler of this.eventListeners) handler(event)
  }

  /** Diagnostics for tests and the status UI. */
  diagnostics() {
    return {
      wsOpen: this.wsOpen,
      wsState: this.ws ? this.ws.readyState : null,
      activeTopics: [...this.listeners.keys()],
      context: this.context,
      limiterPeak: this.limiter.peakCount,
      limiterMax: this.limiter.max,
      pollingRequests: this.pollingRequests,
      batchRequests: this.batchRequests,
      batchCalls: this.batcher.batchCalls,
      batchSubrequestCount: this.batcher.subrequestCount,
    }
  }
}

async function safeBody(response: Response): Promise<unknown> {
  try {
    const type = response.headers.get("content-type") ?? ""
    if (type.includes("application/json")) return await response.json()
    return await response.text()
  } catch {
    return undefined
  }
}
