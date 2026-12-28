import {
  assertValidInfo,
  validateManifest,
  validateWsFrame,
  type AssetKind,
  type AuthMode,
  type BatchRequest,
  type BatchResponse,
  type ClientContext,
  type LatencyMode,
  type RobotInfo,
  type RobotManifest,
  type SettingValue,
  type WsFrame,
} from "./index.ts"

export interface PanelsAsset {
  content: string | Uint8Array
  contentType?: string
  kind?: AssetKind
  sha256?: string
  etag?: string
  headers?: Record<string, string>
}

export interface PanelsStats {
  startedAt: number
  requestCounts: Record<string, number>
  totalRequests: number
  assetDownloads: number
  assetNotModified: number
  batchCalls: number
  batchSubrequestCount: number
  batchAttempts: number
  batchPaths: (string | undefined)[][]
  authFailures: number
  logins: number
  wsConnections: number
  contextUpdates: number
  eventsSent: number
  publishes: number
  settingsUpdates: number
  contextHistory: unknown[]
  lastPublish: { topic: string; payload: unknown; ts: number } | null
  assetContentHash: Record<string, string>
}

export interface PanelsRouteContext {
  method: string
  path: string
  url: URL
  headers: Headers
  body: unknown
  text: string
  robot: PanelsRobot
}

export type PanelsRouteResult =
  | void
  | Response
  | {
      status?: number
      body?: unknown
      headers?: Record<string, string>
    }

export interface PanelsRoute {
  method?: string | string[]
  /** Exact path or a prefix ending in `*`. */
  path: string
  /** Public routes are evaluated before authentication (used by `_test/*` helpers). */
  public?: boolean
  handler: (ctx: PanelsRouteContext) => PanelsRouteResult | Promise<PanelsRouteResult>
}

export interface PanelsAuthOptions {
  mode?: AuthMode
  key?: string
  username?: string
  password?: string
  verifyKey?: (key: string) => boolean | Promise<boolean>
  verifyToken?: (token: string) => boolean | Promise<boolean>
  login?: (
    username: string,
    password: string,
  ) => { token: string; expiresAt?: number } | null | Promise<{ token: string; expiresAt?: number } | null>
  tokenTtlMs?: number
}

export interface PanelsTopicProviderContext {
  robot: PanelsRobot
  topic: string
}

export type PanelsTopicProvider = (ctx: PanelsTopicProviderContext) => unknown | Promise<unknown>

export interface PanelsServerOptions {
  info: RobotInfo | (() => RobotInfo)
  manifest: RobotManifest | (() => RobotManifest | Promise<RobotManifest>)
  settings?: {
    values?: Record<string, SettingValue> | (() => Record<string, SettingValue>)
    update?: (
      patch: Record<string, unknown>,
      ctx: { current: Record<string, SettingValue>; robot: PanelsRobot },
    ) => Record<string, SettingValue> | Promise<Record<string, SettingValue>>
    /** Restrict PATCH keys; defaults to the keys of the manifest schema or current values. */
    keys?: string[]
  }
  assets?: Record<string, PanelsAsset> | (() => Record<string, PanelsAsset>)
  auth?: PanelsAuthOptions
  routes?: PanelsRoute[]
  topics?: Record<string, PanelsTopicProvider>
  onPublish?: (topic: string, payload: unknown, ctx: { robot: PanelsRobot; source: "http" | "ws" }) => unknown
  onSettingsChange?: (
    settings: Record<string, SettingValue>,
    patch: Record<string, unknown>,
  ) => void | Promise<void>
  onContext?: (context: ClientContext, client: PanelsWsClientInfo) => void
  /** Optional request wrapper, e.g. to simulate lwIP concurrency limits on embedded robots. */
  around?: (ctx: { method: string; path: string; url: URL }, next: () => Promise<Response>) => Promise<Response>
  /** Optional response compressor implementations (the Node adapter plugs in zlib). */
  compress?: {
    gzip?: (data: Uint8Array) => Uint8Array | Promise<Uint8Array>
    br?: (data: Uint8Array) => Uint8Array | Promise<Uint8Array>
  }
  wsIntervalBaseMs?: Partial<Record<LatencyMode, number>>
}

export interface PanelsWsClientInfo {
  id: number
  topics: string[]
  context: ClientContext
  contextReceived: boolean
}

export interface PanelsWsSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  onMessage(handler: (data: string | Uint8Array) => void): void
  onClose(handler: () => void): void
}

interface WsClient {
  id: number
  socket: PanelsWsSocket
  authenticated: boolean
  topics: Set<string>
  context: ClientContext
  contextReceived: boolean
  lastSent: Map<string, number>
  queue: Promise<void>
}

const POLL_INTERVALS: Record<LatencyMode, number> = {
  full: 200,
  balanced: 500,
  "low-bandwidth": 1000,
  minimal: 2500,
}

const WS_INTERVALS: Record<LatencyMode, number> = {
  full: 100,
  balanced: 250,
  "low-bandwidth": 1000,
  minimal: 2500,
}

export interface BeaconOptions {
  port: number
  host?: string
  ttlMs?: number
  path?: string
}

/** Build the compact UDP discovery beacon shared across SDK languages. */
export function buildBeacon(info: RobotInfo, options: BeaconOptions): Record<string, unknown> {
  return {
    t: "panels.beacon",
    id: info.id,
    name: info.name,
    port: options.port,
    ...(options.host ? { host: options.host } : {}),
    ...(options.path ? { path: options.path } : {}),
    transport: info.transport,
    protocolVersion: info.protocolVersion,
    assetsVersion: info.assetsVersion,
    edition: info.edition,
    auth: { mode: info.auth.mode },
    ...(info.icon ? { icon: info.icon } : {}),
    ...(info.description ? { description: info.description } : {}),
    capabilities: info.capabilities,
    limits: info.limits,
    ttlMs: options.ttlMs ?? 2500,
  }
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? new TextEncoder().encode(content) : content
}

function fnv1a(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

function randomHex(bytes = 18): string {
  const data = new Uint8Array(bytes)
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(data)
  } else {
    for (let i = 0; i < bytes; i++) data[i] = Math.floor(Math.random() * 256)
  }
  return [...data].map((b) => b.toString(16).padStart(2, "0")).join("")
}

function routeMatches(route: PanelsRoute, method: string, path: string): boolean {
  if (route.method) {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    if (!methods.some((m) => m.toUpperCase() === method)) return false
  }
  if (route.path.endsWith("*")) return path.startsWith(route.path.slice(0, -1))
  return route.path === path
}

/** Exact routes take precedence over prefix routes regardless of declaration order. */
function findRoute(routes: PanelsRoute[], method: string, path: string, publicOnly?: boolean): PanelsRoute | undefined {
  const candidates = routes.filter((r) => (publicOnly === undefined ? true : Boolean(r.public) === publicOnly))
  for (const route of candidates) {
    if (!route.path.endsWith("*") && routeMatches(route, method, path)) return route
  }
  for (const route of candidates) {
    if (route.path.endsWith("*") && routeMatches(route, method, path)) return route
  }
  return undefined
}

export class PanelsRobot {
  readonly options: PanelsServerOptions
  readonly stats: PanelsStats
  private tokens = new Map<string, number>()
  private wsClients = new Set<WsClient>()
  private nextClientId = 1
  private assetVersionOverride: string | null = null
  private settingValues: Record<string, SettingValue> | null = null

  constructor(options: PanelsServerOptions) {
    this.options = options
    this.stats = {
      startedAt: Date.now(),
      requestCounts: {},
      totalRequests: 0,
      assetDownloads: 0,
      assetNotModified: 0,
      batchCalls: 0,
      batchSubrequestCount: 0,
      batchAttempts: 0,
      batchPaths: [],
      authFailures: 0,
      logins: 0,
      wsConnections: 0,
      contextUpdates: 0,
      eventsSent: 0,
      publishes: 0,
      settingsUpdates: 0,
      contextHistory: [],
      lastPublish: null,
      assetContentHash: {},
    }
  }

  getInfo(): RobotInfo {
    const raw = typeof this.options.info === "function" ? this.options.info() : this.options.info
    const info = assertValidInfo(this.assetVersionOverride ? { ...raw, assetsVersion: this.assetVersionOverride } : raw)
    const authMode = this.options.auth?.mode ?? info.auth.mode
    if (authMode !== info.auth.mode) return { ...info, auth: { ...info.auth, mode: authMode } }
    return info
  }

  async getManifest(): Promise<RobotManifest> {
    const raw =
      typeof this.options.manifest === "function" ? await this.options.manifest() : this.options.manifest
    const manifest = this.assetVersionOverride
      ? { ...raw, assetsVersion: this.assetVersionOverride }
      : raw
    const validation = validateManifest(manifest)
    if (!validation.valid) {
      throw new Error(`Invalid manifest: ${validation.errors.join("; ")}`)
    }
    return manifest
  }

  getSettings(): Record<string, SettingValue> {
    if (this.settingValues) return { ...this.settingValues }
    const values = this.options.settings?.values
    if (!values) return {}
    const resolved = typeof values === "function" ? values() : values
    return { ...resolved }
  }

  resetStats() {
    const s = this.stats
    s.requestCounts = {}
    s.totalRequests = 0
    s.assetDownloads = 0
    s.assetNotModified = 0
    s.batchCalls = 0
    s.batchSubrequestCount = 0
    s.batchAttempts = 0
    s.batchPaths = []
    s.authFailures = 0
    s.logins = 0
    s.wsConnections = 0
    s.contextUpdates = 0
    s.eventsSent = 0
    s.publishes = 0
    s.settingsUpdates = 0
    s.contextHistory = []
  }

  statsSnapshot() {
    const active = new Set<string>()
    for (const client of this.wsClients) for (const topic of client.topics) active.add(topic)
    return {
      ...this.stats,
      uptimeMs: Date.now() - this.stats.startedAt,
      wsClientsOpen: this.wsClients.size,
      subscriptions: [...this.wsClients].reduce((n, c) => n + c.topics.size, 0),
      activeTopics: [...active],
      clientContexts: [...this.wsClients].map((c) => c.context),
      settings: this.getSettings(),
    }
  }

  expireTokens() {
    this.tokens.clear()
  }

  /** Override the advertised assetsVersion (hot reload helpers). */
  setAssetsVersion(version: string | null) {
    this.assetVersionOverride = version
  }

  private authMode(): AuthMode {
    return this.options.auth?.mode ?? this.getInfo().auth.mode
  }

  private bearer(headers: Headers): string {
    const header = headers.get("authorization") ?? ""
    const match = /^Bearer\s+(.+)$/i.exec(header)
    return match ? match[1].trim() : ""
  }

  private async isValidKey(key: string): Promise<boolean> {
    const auth = this.options.auth
    if (auth?.verifyKey) return await auth.verifyKey(key)
    return Boolean(auth?.key) && key === auth.key
  }

  private async isValidToken(token: string): Promise<boolean> {
    const auth = this.options.auth
    if (auth?.verifyToken) {
      if (await auth.verifyToken(token)) return true
    }
    const expires = this.tokens.get(token)
    return Boolean(expires && expires > Date.now())
  }

  private async isAuthorized(headers: Headers): Promise<boolean> {
    const mode = this.authMode()
    if (mode === "none") return true
    const bearer = this.bearer(headers)
    if (!bearer) return false
    if (mode === "key") return this.isValidKey(bearer)
    if (mode === "account") return this.isValidToken(bearer)
    return false
  }

  private async handleLogin(body: unknown): Promise<{ status: number; body: unknown }> {
    const mode = this.authMode()
    if (mode !== "account") return { status: 404, body: { error: "account auth is disabled" } }
    const payload = (body ?? {}) as { username?: unknown; password?: unknown }
    const username = typeof payload.username === "string" ? payload.username : ""
    const password = typeof payload.password === "string" ? payload.password : ""
    const auth = this.options.auth
    let result: { token: string; expiresAt?: number } | null = null
    if (auth?.login) {
      result = await auth.login(username, password)
    } else if (
      typeof auth?.username === "string" &&
      typeof auth.password === "string" &&
      username === auth.username &&
      password === auth.password
    ) {
      const expiresAt = Date.now() + (auth.tokenTtlMs ?? 60 * 60 * 1000)
      result = { token: randomHex(18), expiresAt }
    }
    if (!result || !result.token) {
      this.stats.authFailures += 1
      return { status: 401, body: { error: "invalid credentials" } }
    }
    const expiresAt = result.expiresAt ?? Date.now() + (auth?.tokenTtlMs ?? 60 * 60 * 1000)
    this.tokens.set(result.token, expiresAt)
    this.stats.logins += 1
    return { status: 200, body: { token: result.token, expiresAt } }
  }

  private currentAssets(): Record<string, PanelsAsset> {
    const assets = this.options.assets
    if (!assets) return {}
    const resolved = typeof assets === "function" ? assets() : assets
    const out: Record<string, PanelsAsset> = {}
    for (const [name, asset] of Object.entries(resolved)) {
      const bytes = toBytes(asset.content)
      const sha256 = asset.sha256 ?? fnvHash(bytes)
      this.stats.assetContentHash[name] = sha256
      out[name] = { ...asset, sha256 }
    }
    return out
  }

  private async serveAsset(
    name: string,
    headers: Headers,
    requestUrl: string,
  ): Promise<Response> {
    if (!name || name.includes("..") || name.includes("/") || name.includes("\\")) {
      return this.json(400, { error: "bad asset path" })
    }
    const asset = this.currentAssets()[name]
    if (!asset) return this.json(404, { error: "asset not found" })
    const bytes = toBytes(asset.content)
    const etag = asset.etag ?? `"${asset.sha256 ?? fnvHash(bytes)}"`
    const baseHeaders: Record<string, string> = {
      "content-type": asset.contentType ?? "application/octet-stream",
      etag,
      "cache-control": "no-cache",
      vary: "Accept-Encoding",
      ...(asset.headers ?? {}),
    }
    if (headers.get("if-none-match") === etag) {
      this.stats.assetNotModified += 1
      return new Response(null, { status: 304, headers: baseHeaders })
    }

    let body: BodyInit = bytes as unknown as BodyInit
    const accept = headers.get("accept-encoding") ?? ""
    const compress = this.options.compress
    if (accept.includes("br") && compress?.br) {
      const compressed = await compress.br(bytes)
      body = toArrayBuffer(compressed)
      baseHeaders["content-encoding"] = "br"
    } else if (accept.includes("gzip") && compress?.gzip) {
      const compressed = await compress.gzip(bytes)
      body = toArrayBuffer(compressed)
      baseHeaders["content-encoding"] = "gzip"
    }
    const length = body instanceof ArrayBuffer ? body.byteLength : bytes.byteLength
    baseHeaders["content-length"] = String(length)
    this.stats.assetDownloads += 1
    void requestUrl
    return new Response(body, { status: 200, headers: baseHeaders })
  }

  private json(status: number, data: unknown, headers: Record<string, string> = {}): Response {
    const body = JSON.stringify(data)
    return new Response(body, {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(new TextEncoder().encode(body).length),
        ...headers,
      },
    })
  }

  private withCors(response: Response, request: Request): Response {
    const headers = new Headers(response.headers)
    headers.set("access-control-allow-origin", request.headers.get("origin") ?? "*")
    headers.set(
      "access-control-allow-headers",
      "authorization, content-type, accept, if-none-match",
    )
    headers.set("access-control-allow-methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS")
    headers.set("access-control-expose-headers", "etag,content-encoding,content-type")
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  private async invokeRoute(
    route: PanelsRoute,
    ctx: Omit<PanelsRouteContext, "robot">,
  ): Promise<Response> {
    const result = await route.handler({ ...ctx, robot: this })
    if (result instanceof Response) return result
    if (!result) return this.json(200, { ok: true })
    const status = result.status ?? 200
    if (result.body === undefined && status === 204) {
      return new Response(null, { status, headers: result.headers })
    }
    return this.json(status, result.body ?? {}, result.headers)
  }

  async updateSettings(
    patch: Record<string, unknown>,
    source: "http" | "batch" | "ws" = "http",
  ): Promise<Record<string, SettingValue>> {
    void source
    const current = this.getSettings()
    const manifest = await this.getManifest().catch(() => null)
    const schemaKeys = manifest?.settingsSchema?.sections.flatMap((s) => s.fields.map((f) => f.key))
    const allowed = new Set(
      this.options.settings?.keys ?? (schemaKeys?.length ? schemaKeys : Object.keys(current)),
    )
    let next: Record<string, SettingValue>
    if (this.options.settings?.update) {
      next = { ...(await this.options.settings.update(patch, { current, robot: this })) }
    } else {
      next = { ...current }
      for (const [key, value] of Object.entries(patch ?? {})) {
        if (!allowed.has(key)) continue
        next[key] = value as SettingValue
      }
    }
    let changed = false
    for (const key of new Set([...Object.keys(current), ...Object.keys(next)])) {
      if (!Object.is(current[key], next[key])) changed = true
    }
    this.settingValues = { ...next }
    if (changed) {
      this.stats.settingsUpdates += 1
      await this.options.onSettingsChange?.(next, patch ?? {})
      this.broadcast({ type: "settings.changed", settings: next })
    }
    return next
  }

  private async dispatchSubrequest(sub: BatchRequest): Promise<{ status: number; body?: unknown; error?: string }> {
    const method = (sub.method ?? "GET").toUpperCase()
    const path = String(sub.path ?? "")
    if (!path.startsWith("/") || path.startsWith("//")) {
      return { status: 400, error: "invalid batch path" }
    }
    const url = new URL(`http://batch.local${path}`)
    try {
      if (url.pathname === "/panels/v1/settings") {
        if (method === "PATCH") {
          const patch = (sub.body ?? {}) as Record<string, unknown>
          if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
            return { status: 400, error: "invalid body" }
          }
          return { status: 200, body: await this.updateSettings(patch, "batch") }
        }
        if (method === "GET") return { status: 200, body: this.getSettings() }
        return { status: 405, error: "method not allowed" }
      }
      if (url.pathname === "/panels/v1/manifest" && method === "GET") {
        return { status: 200, body: await this.getManifest() }
      }
      if (url.pathname === "/panels/v1/poll" && method === "GET") {
        return { status: 200, body: await this.poll(url) }
      }
      const batchRoute = findRoute(this.options.routes ?? [], method, url.pathname)
      if (batchRoute) {
        const result = await batchRoute.handler({
          method,
          path: url.pathname,
          url,
          headers: new Headers(),
          body: sub.body,
          text: sub.body === undefined ? "" : JSON.stringify(sub.body),
          robot: this,
        })
        if (result instanceof Response) {
          const text = await result.text()
          let body: unknown = text
          try {
            body = text ? JSON.parse(text) : undefined
          } catch {
            // keep text
          }
          return result.ok
            ? { status: result.status, body }
            : { status: result.status, error: typeof body === "object" && body ? String((body as any).error ?? text) : text }
        }
        if (!result) return { status: 200, body: { ok: true } }
        const status = result.status ?? 200
        return status >= 400
          ? { status, error: extractError(result.body) ?? "request failed", ...(result.body !== undefined ? { body: result.body } : {}) }
          : { status, body: result.body }
      }
      return { status: 404, error: `batch target not found: ${url.pathname}` }
    } catch (error) {
      return { status: 500, error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async poll(url: URL): Promise<{ values: Record<string, unknown> }> {
    const topics = (url.searchParams.get("topics") ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
    const values: Record<string, unknown> = {}
    const providers = this.options.topics ?? {}
    for (const topic of topics) {
      const provider = providers[topic]
      if (!provider) continue
      values[topic] = await provider({ robot: this, topic })
    }
    return { values }
  }

  private async dispatch(request: Request, url: URL, text: string, body: unknown): Promise<Response> {
    const method = request.method.toUpperCase()
    const path = url.pathname
    const headers = request.headers

    if (path === "/panels/v1/info" && method === "GET") {
      return this.json(200, this.getInfo())
    }

    const routes = this.options.routes ?? []
    const routeCtx = { method, path, url, headers, body, text }

    // Public helper routes (_test/*) are evaluated before auth, matching the reference robots.
    const publicRoute = findRoute(routes, method, path, true)
    if (publicRoute) return this.invokeRoute(publicRoute, routeCtx)

    if (path === "/panels/v1/auth/login" && method === "POST") {
      const result = await this.handleLogin(body)
      return this.json(result.status, result.body)
    }

    if (path.startsWith("/panels/v1/assets/") && method === "GET") {
      if (!(await this.isAuthorized(headers))) {
        this.stats.authFailures += 1
        return this.json(401, { error: "unauthorized" })
      }
      let name: string
      try {
        name = decodeURIComponent(path.slice("/panels/v1/assets/".length))
      } catch {
        return this.json(400, { error: "bad asset path" })
      }
      return this.serveAsset(name, headers, url.toString())
    }

    if (!(await this.isAuthorized(headers))) {
      this.stats.authFailures += 1
      return this.json(401, { error: "unauthorized" })
    }

    if (path === "/panels/v1/manifest" && method === "GET") {
      return this.json(200, await this.getManifest())
    }

    if (path === "/panels/v1/settings") {
      if (method === "GET") return this.json(200, this.getSettings())
      if (method === "PATCH") {
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return this.json(400, { error: "invalid body" })
        }
        return this.json(200, await this.updateSettings(body as Record<string, unknown>, "http"))
      }
      return this.json(405, { error: "method not allowed" })
    }

    if (path === "/panels/v1/batch") {
      this.stats.batchAttempts += 1
      const info = this.getInfo()
      if (!info.capabilities.batch) {
        return this.json(405, { error: "batching disabled on this robot" })
      }
      if (method !== "POST") return this.json(405, { error: "method not allowed" })
      if (!Array.isArray(body)) return this.json(400, { error: "batch body must be an array" })
      const subs = body as BatchRequest[]
      this.stats.batchCalls += 1
      this.stats.batchSubrequestCount += subs.length
      this.stats.batchPaths.push(subs.map((s) => (s && typeof s === "object" ? s.path : undefined)))
      if (this.stats.batchPaths.length > 100) this.stats.batchPaths.shift()
      const responses: BatchResponse[] = []
      for (let index = 0; index < subs.length; index++) {
        const sub = subs[index]
        if (!sub || typeof sub !== "object" || typeof sub.path !== "string") {
          responses.push({ id: `s${index}`, status: 400, error: "invalid batch request" })
          continue
        }
        const result = await this.dispatchSubrequest(sub)
        responses.push({ id: sub.id ?? `s${index}`, ...result })
      }
      return this.json(200, responses)
    }

    if (path === "/panels/v1/publish" && method === "POST") {
      const payload = (body ?? {}) as { topic?: unknown; payload?: unknown }
      if (!payload || typeof payload.topic !== "string") {
        return this.json(400, { error: "topic required" })
      }
      await this.publish(payload.topic, payload.payload, "http")
      return this.json(200, { ok: true })
    }

    if (path === "/panels/v1/poll" && method === "GET") {
      return this.json(200, await this.poll(url))
    }

    const protectedRoute = findRoute(routes, method, path, false)
    if (protectedRoute) return this.invokeRoute(protectedRoute, routeCtx)

    return this.json(404, { error: "not found" })
  }

  /** Runtime-neutral request handler (Web Fetch API; used by the Node adapter and tests). */
  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    if (method === "OPTIONS") {
      const response = new Response(null, { status: 204 })
      return this.withCors(response, request)
    }
    this.stats.totalRequests += 1
    this.stats.requestCounts[url.pathname] = (this.stats.requestCounts[url.pathname] ?? 0) + 1

    let text = ""
    let body: unknown = {}
    if (method !== "GET" && method !== "HEAD") {
      try {
        text = await request.clone().text()
      } catch {
        text = ""
      }
      if (text) {
        try {
          body = JSON.parse(text)
        } catch {
          body = null
        }
      }
    }

    const run = () => this.dispatch(request, url, text, body)
    let response: Response
    try {
      response = this.options.around
        ? await this.options.around({ method, path: url.pathname, url }, run)
        : await run()
    } catch (error) {
      console.error("[panels-sdk] request error", error)
      response = this.json(500, { error: error instanceof Error ? error.message : String(error) })
    }
    return this.withCors(response, request)
  }

  async publish(topic: string, payload: unknown, source: "http" | "ws" = "http"): Promise<void> {
    this.stats.publishes += 1
    this.stats.lastPublish = { topic, payload, ts: Date.now() }
    await this.options.onPublish?.(topic, payload, { robot: this, source })
    this.emitEvent(topic, payload, { throttle: false })
  }

  /** Broadcast a raw server frame to every authenticated WebSocket client. */
  broadcast(frame: WsFrame | Record<string, unknown>) {
    for (const client of this.wsClients) {
      if (client.authenticated) this.send(client, frame)
    }
  }

  notify(message: string, level: "info" | "warning" | "error" = "info") {
    this.broadcast({ type: "notification", message, level })
  }

  broadcastAssetsChanged(assetsVersion: string, override = false) {
    if (override) this.setAssetsVersion(assetsVersion)
    this.broadcast({ type: "assets.changed", assetsVersion })
  }

  private clientInterval(client: WsClient, info: RobotInfo): number {
    const base = (this.options.wsIntervalBaseMs ?? WS_INTERVALS)[client.context.latencyMode] ??
      WS_INTERVALS.full
    let effective = Number.POSITIVE_INFINITY
    const robotMax = info.limits.maxTelemetryHz
    const override = client.context.overrides?.maxTelemetryHz
    if (typeof robotMax === "number" && robotMax > 0) effective = robotMax
    if (typeof override === "number" && override > 0) effective = Math.min(effective, override)
    if (!Number.isFinite(effective)) return base
    return Math.max(base, Math.ceil(1000 / Math.max(0.001, effective)))
  }

  /** Push an event to subscribed WebSocket clients, respecting context visibility and throttling. */
  emitEvent(topic: string, payload: unknown, options: { throttle?: boolean } = {}) {
    const throttle = options.throttle ?? true
    const info = this.getInfo()
    const now = Date.now()
    for (const client of this.wsClients) {
      if (!client.authenticated) continue
      if (!client.topics.has(topic)) continue
      if (client.contextReceived && !client.context.activeTopics.includes(topic)) continue
      if (throttle) {
        const interval = this.clientInterval(client, info)
        const last = client.lastSent.get(topic) ?? 0
        if (now - last < interval) continue
        client.lastSent.set(topic, now)
      }
      this.send(client, { type: "event", topic, payload, ts: now })
    }
  }

  private send(client: WsClient, frame: unknown) {
    try {
      client.socket.send(JSON.stringify(frame))
      this.stats.eventsSent += 1
    } catch {
      // Socket errors are handled by the close callback.
    }
  }

  private async isValidWsCredential(frame: Record<string, unknown>): Promise<boolean> {
    const mode = this.authMode()
    if (mode === "none") return true
    if (mode === "key") {
      return typeof frame.key === "string" && (await this.isValidKey(frame.key))
    }
    if (mode === "account") {
      return typeof frame.token === "string" && (await this.isValidToken(frame.token))
    }
    return false
  }

  /** Attach a WebSocket connection (Node adapter or tests) to the robot. */
  attachWebSocket(socket: PanelsWsSocket): PanelsWsClientInfo {
    const client: WsClient = {
      id: this.nextClientId++,
      socket,
      authenticated: this.authMode() === "none",
      topics: new Set(),
      context: { latencyMode: "full", visibleWidgets: [], activeTopics: [] },
      contextReceived: false,
      lastSent: new Map(),
      queue: Promise.resolve(),
    }
    this.wsClients.add(client)
    this.stats.wsConnections += 1

    const closeUnauthorized = () => {
      this.stats.authFailures += 1
      this.send(client, { type: "error", message: "unauthorized" })
      try {
        socket.close(4401, "unauthorized")
      } catch {
        // ignore
      }
    }

    const processMessage = async (raw: string | Uint8Array) => {
      let frame: Record<string, unknown>
      try {
        const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw)
        frame = JSON.parse(text)
      } catch {
        this.send(client, { type: "error", message: "invalid JSON frame" })
        return
      }
      if (!frame || typeof frame.type !== "string") return
      if (frame.type === "auth") {
        if (!(await this.isValidWsCredential(frame))) {
          closeUnauthorized()
          return
        }
        client.authenticated = true
        return
      }
      if (!client.authenticated) {
        closeUnauthorized()
        return
      }
      const validation = validateWsFrame(frame)
      if (!validation.valid) {
        this.send(client, { type: "error", message: validation.errors.join("; ") || "invalid frame" })
        return
      }
      switch (frame.type) {
        case "subscribe":
          if (typeof frame.topic === "string") {
            client.topics.add(frame.topic)
            this.send(client, { type: "subscribed", topic: frame.topic })
          }
          break
        case "unsubscribe":
          if (typeof frame.topic === "string") {
            client.topics.delete(frame.topic)
            this.send(client, { type: "unsubscribed", topic: frame.topic })
          }
          break
        case "publish":
          if (typeof frame.topic === "string") {
            await this.publish(frame.topic, frame.payload, "ws")
          }
          break
        case "client.context": {
          const context = frame.context as ClientContext
          if (context && typeof context === "object") {
            client.context = {
              latencyMode: context.latencyMode ?? "full",
              overrides: context.overrides,
              visibleWidgets: Array.isArray(context.visibleWidgets) ? context.visibleWidgets : [],
              activeTopics: Array.isArray(context.activeTopics) ? context.activeTopics : [],
            }
            client.contextReceived = true
            this.stats.contextUpdates += 1
            this.stats.contextHistory.push(client.context)
            if (this.stats.contextHistory.length > 100) this.stats.contextHistory.shift()
            this.options.onContext?.(client.context, this.clientInfo(client))
          }
          break
        }
        default:
          break
      }
    }

    socket.onMessage((raw) => {
      client.queue = client.queue.then(() => processMessage(raw)).catch(() => {})
    })

    socket.onClose(() => {
      this.wsClients.delete(client)
    })

    return this.clientInfo(client)
  }

  private clientInfo(client: WsClient): PanelsWsClientInfo {
    return {
      id: client.id,
      topics: [...client.topics],
      context: client.context,
      contextReceived: client.contextReceived,
    }
  }

  get pollIntervalBaseMs(): Record<LatencyMode, number> {
    return POLL_INTERVALS
  }
}

function extractError(body: unknown): string | undefined {
  if (body && typeof body === "object" && "error" in body) {
    const error = (body as { error?: unknown }).error
    return typeof error === "string" ? error : undefined
  }
  return undefined
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer
  }
  // Copy into an exactly-sized ArrayBuffer. Buffer.prototype.slice() returns a
  // view (not a copy), and Node's zlib returns Buffers backed by a pooled
  // 64 KiB ArrayBuffer, so slicing a Buffer would leak the entire pool.
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

// Used only when an asset has no sha256/etag; keeps ETags stable and dependency-free.
function fnvHash(bytes: Uint8Array): string {
  return fnv1a(bytes)
}
