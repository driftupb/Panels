import http from "node:http"
import crypto from "node:crypto"
import zlib from "node:zlib"
import fs from "node:fs"
import path from "node:path"
import dgram from "node:dgram"
import { fileURLToPath } from "node:url"
import { WebSocketServer } from "ws"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ASSET_DIR = path.join(__dirname, "public", "assets")

const PORT = Number(process.env.PORT || 4101)
const HOST = process.env.HOST || "127.0.0.1"
const AUTH_MODE = process.env.AUTH_MODE || "none"
const API_KEY = process.env.PANELS_KEY || "demo-secret"
const ACCOUNT_USER = process.env.PANELS_USER || "admin"
const ACCOUNT_PASS = process.env.PANELS_PASS || "secret"
const DISCOVERY_PORT = Number(process.env.DISCOVERY_PORT || 47777)
const BROADCAST = process.env.BROADCAST !== "0"
const DISCOVERY_TTL_MS = Number(process.env.DISCOVERY_TTL_MS || 2000)
const WS_ENABLED = process.env.WS_DISABLED !== "1"
const ASSETS_BASE_URL = process.env.EXTERNAL_ASSETS_BASE_URL || undefined

const ROBOT_ID = process.env.ROBOT_ID || "demo-robot"
const ROBOT_NAME = process.env.ROBOT_NAME || "Rover Alpha"

let versionNumber = 1
const assetVersion = () => `v${versionNumber}`

const telemetry = { battery: 87, speed: 0.4, mode: "auto", online: true, rev: assetVersion(), ts: Date.now() }
const logs = [{ level: "info", message: "Demo robot booted", ts: Date.now() }]
const camera = { frame: 0, width: 320, height: 240, ts: Date.now() }
let calibrations = 0
let tick = 0

const settings = {
  enabled: true,
  maxSpeed: 4.5,
  playbackRate: 10,
  mode: "auto",
  label: "Demo Rover",
}
const SETTINGS_KEYS = new Set(Object.keys(settings))

const tokens = new Map()

const stats = {
  startedAt: Date.now(),
  requestCounts: {},
  totalRequests: 0,
  assetDownloads: 0,
  assetNotModified: 0,
  batchCalls: 0,
  batchSubrequestCount: 0,
  batchPaths: [],
  authFailures: 0,
  logins: 0,
  wsConnections: 0,
  subscriptions: 0,
  contextUpdates: 0,
  eventsSent: 0,
  actions: 0,
  publishes: 0,
  settingsUpdates: 0,
  contextHistory: [],
  lastPublish: null,
  lastAction: null,
  assetContentHash: {},
}

const wsClients = new Set()

function currentAssets() {
  const files = {
    "icon.svg": { file: "icon.svg", type: "image/svg+xml", kind: "icon", transform: false },
    "demo-theme.css": { file: "demo-theme.css", type: "text/css", kind: "style", transform: false },
    "panels-demo-robot.css": { file: "panels-demo-robot.css", type: "text/css", kind: "style", transform: false },
    "svelte-widget.js": { file: "svelte-widget.js", type: "text/javascript", kind: "bundle", transform: true },
    "react-widget.js": { file: "react-widget.js", type: "text/javascript", kind: "bundle", transform: true },
  }
  const out = {}
  for (const [name, info] of Object.entries(files)) {
    const full = path.join(ASSET_DIR, info.file)
    if (!fs.existsSync(full)) continue
    let content = fs.readFileSync(full, "utf8")
    if (info.transform) {
      // Make the build tag visible in the UI and change the bundle hash on hot reload.
      content = content.replaceAll("PANELS_BUILD_REV", assetVersion())
    }
    const buffer = Buffer.from(content)
    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex")
    stats.assetContentHash[name] = sha256
    out[name] = { ...info, buffer, sha256 }
  }
  return out
}

function manifest() {
  const assets = currentAssets()
  const assetEntries = Object.entries(assets).map(([name, a]) => ({
    path: `/panels/v1/assets/${name}`,
    sha256: a.sha256,
    kind: a.kind,
    size: a.buffer.length,
  }))

  return {
    assetsVersion: assetVersion(),
    ...(ASSETS_BASE_URL ? { assetsBaseUrl: ASSETS_BASE_URL } : {}),
    assets: assetEntries,
    widgets: [
      {
        id: "demo-svelte",
        name: "Svelte Telemetry",
        entry: "/panels/v1/assets/svelte-widget.js",
        mountName: "widget",
        minW: 3,
        minH: 3,
        maxW: 12,
        maxH: 12,
        topics: ["telemetry"],
      },
      {
        id: "demo-react",
        name: "React Status",
        entry: "/panels/v1/assets/react-widget.js",
        mountName: "mount",
        minW: 3,
        minH: 3,
        maxW: 12,
        maxH: 12,
        topics: ["telemetry", "/panels/v1/status"],
      },
      {
        id: "demo-status",
        name: "Rover KPI",
        builtin: "telemetry",
        config: {
          title: "Rover KPI",
          topic: "telemetry",
          batchPath: "/panels/v1/status",
          metrics: [
            { key: "battery", label: "Battery", unit: "%" },
            { key: "speed", label: "Speed", unit: "m/s" },
            { key: "mode", label: "Mode" },
            { key: "rev", label: "Assets" },
          ],
        },
        minW: 3,
        minH: 2,
        topics: ["telemetry"],
      },
      {
        id: "demo-status-2",
        name: "Rover KPI 2",
        builtin: "telemetry",
        config: {
          title: "Rover KPI 2",
          topic: "telemetry",
          batchPath: "/panels/v1/status",
          metrics: [
            { key: "battery", label: "Battery", unit: "%" },
            { key: "calibrations", label: "Calibrations" },
            { key: "rev", label: "Assets" },
          ],
        },
        minW: 3,
        minH: 2,
        topics: ["telemetry"],
      },
      {
        id: "demo-logs",
        name: "Robot Logs",
        builtin: "logs",
        config: { title: "Robot Logs", topic: "panels.logs" },
        minW: 4,
        minH: 3,
        topics: ["panels.logs"],
      },
    ],
    navlets: [
      { id: "workspaces", name: "Workspaces", builtin: "workspaces" },
      { id: "connection", name: "Robot Status", builtin: "connection" },
      {
        id: "demo-navlet",
        name: "Demo Navlet",
        entry: "/panels/v1/assets/svelte-widget.js",
        mountName: "navlet",
        topics: ["telemetry"],
      },
      {
        id: "demo-badge",
        name: "Battery Badge",
        builtin: "badge",
        config: { label: "Battery", topic: "telemetry", field: "battery", unit: "%" },
        topics: ["telemetry"],
      },
    ],
    templates: [
      {
        name: "Rover Overview",
        widgets: [
          { x: 0, y: 0, w: 3, h: 4, widgets: [{ widgetID: "demo-svelte" }] },
          { x: 3, y: 0, w: 3, h: 4, widgets: [{ widgetID: "demo-react" }] },
          { x: 6, y: 0, w: 3, h: 2, widgets: [{ widgetID: "demo-status" }] },
          { x: 9, y: 0, w: 3, h: 2, widgets: [{ widgetID: "demo-status-2" }] },
          { x: 6, y: 2, w: 6, h: 4, widgets: [{ widgetID: "demo-logs" }] },
        ],
        navlets: [
          { navletID: "workspaces" },
          { navletID: "connection" },
          { navletID: "demo-navlet" },
          { navletID: "demo-badge" },
        ],
      },
      {
        name: "Telemetry Wall",
        widgets: [
          { x: 0, y: 0, w: 6, h: 3, widgets: [{ widgetID: "demo-svelte" }, { widgetID: "demo-react" }] },
          { x: 0, y: 3, w: 6, h: 3, widgets: [{ widgetID: "demo-status" }] },
          { x: 6, y: 0, w: 6, h: 6, widgets: [{ widgetID: "demo-logs" }] },
        ],
        navlets: [
          { navletID: "workspaces" },
          { navletID: "connection" },
          { navletID: "demo-badge" },
        ],
      },
    ],
    settingsSchema: {
      sections: [
        {
          id: "drive",
          title: "Drive",
          description: "Schema-driven robot settings",
          fields: [
            { key: "enabled", label: "Drive enabled", type: "boolean", default: true },
            {
              key: "maxSpeed",
              label: "Max speed (m/s)",
              type: "range",
              min: 1,
              max: 10,
              step: 0.5,
              default: 4.5,
            },
            {
              key: "playbackRate",
              label: "Telemetry rate (Hz)",
              type: "number",
              min: 1,
              max: 60,
              default: 10,
            },
            {
              key: "mode",
              label: "Drive mode",
              type: "select",
              options: [
                { label: "Autonomous", value: "auto" },
                { label: "Manual", value: "manual" },
                { label: "Safe", value: "safe" },
              ],
              default: "auto",
            },
            { key: "label", label: "Robot label", type: "string", default: "Demo Rover" },
            { key: "calibrate", label: "Calibrate sensors", type: "action" },
          ],
        },
      ],
    },
  }
}

function info() {
  return {
    id: ROBOT_ID,
    name: ROBOT_NAME,
    icon: "/panels/v1/assets/icon.svg",
    description: "Reference HTTP+WS robot with Svelte and React widgets",
    transport: "http",
    protocolVersion: 1,
    assetsVersion: assetVersion(),
    auth: { mode: AUTH_MODE },
    capabilities: { ws: WS_ENABLED, batch: true, settings: true, declarativeOnly: false },
    limits: { maxConcurrentRequests: 6, maxTelemetryHz: 60 },
  }
}

function json(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

function unauthorized(res) {
  stats.authFailures += 1
  json(res, 401, { error: "unauthorized" })
}

function bearer(req) {
  const header = req.headers.authorization || ""
  const match = /^Bearer\s+(.+)$/i.exec(header)
  return match ? match[1] : ""
}

function isValidWsCredential(frame) {
  if (AUTH_MODE === "none") return true
  if (AUTH_MODE === "key") return frame.key === API_KEY
  if (AUTH_MODE === "account") {
    const expires = tokens.get(frame.token || "")
    return Boolean(expires && expires > Date.now())
  }
  return false
}

function isAuthorized(req, url) {
  if (AUTH_MODE === "none") return true
  if (AUTH_MODE === "key") return bearer(req) === API_KEY
  if (AUTH_MODE === "account") {
    const token = bearer(req)
    const expires = tokens.get(token)
    if (expires && expires > Date.now()) return true
    return false
  }
  return false
}

function checkAuth(req, res, url) {
  if (isAuthorized(req, url)) return true
  unauthorized(res)
  return false
}

function updateSettings(patch) {
  let changed = false
  for (const [key, value] of Object.entries(patch || {})) {
    if (!SETTINGS_KEYS.has(key)) continue
    if (settings[key] !== value) changed = true
    settings[key] = value
  }
  if (changed) {
    stats.settingsUpdates += 1
    broadcast({ type: "settings.changed", settings: { ...settings } })
    logs.push({ level: "info", message: `Settings updated: ${Object.keys(patch || {}).join(", ")}`, ts: Date.now() })
    if (logs.length > 50) logs.shift()
  }
  return settings
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v))
}

function nextTelemetry() {
  tick += 1
  telemetry.battery = Math.round((84 + Math.sin(tick / 9) * 6) * 10) / 10
  telemetry.speed = Math.round((settings.maxSpeed * (0.2 + 0.15 * Math.sin(tick / 5))) * 100) / 100
  telemetry.mode = settings.mode
  telemetry.online = settings.enabled
  telemetry.rev = assetVersion()
  telemetry.ts = Date.now()
  camera.frame = tick
  camera.ts = Date.now()
  return telemetry
}

function telemetrySnapshot() {
  return {
    battery: telemetry.battery,
    speed: telemetry.speed,
    mode: settings.mode,
    online: settings.enabled,
    rev: assetVersion(),
    ts: Date.now(),
  }
}

function action(name, body) {
  if (name !== "calibrate") return null
  calibrations += 1
  stats.actions += 1
  stats.lastAction = { name, body, count: calibrations, ts: Date.now() }
  logs.push({ level: "info", message: `Calibration #${calibrations} started`, ts: Date.now() })
  if (logs.length > 50) logs.shift()
  return { ok: true, action: name, count: calibrations }
}

function handlePublish(topic, payload) {
  stats.publishes += 1
  stats.lastPublish = { topic, payload, ts: Date.now() }
  if (topic === "control" && payload && typeof payload === "object") {
    if (typeof payload.speed === "number") telemetry.speed = payload.speed
    if (typeof payload.enabled === "boolean") settings.enabled = payload.enabled
  }
  if (topic === "panels.logs" && payload) {
    logs.push(typeof payload === "string" ? { level: "info", message: payload, ts: Date.now() } : { ts: Date.now(), ...payload })
    if (logs.length > 50) logs.shift()
  }
  // Fan out published events to subscribers of the topic.
  for (const client of wsClients) {
    if (client.authenticated && client.topics.has(topic)) {
      send(client, { type: "event", topic, payload, ts: Date.now() })
    }
  }
}

function send(client, frame) {
  if (client.ws.readyState !== 1) return
  try {
    client.ws.send(JSON.stringify(frame))
    stats.eventsSent += 1
  } catch {
    // ignore
  }
}

function broadcast(frame) {
  for (const client of wsClients) {
    if (client.authenticated) send(client, frame)
  }
}

function activeTopicsUnion() {
  const set = new Set()
  for (const client of wsClients) {
    for (const t of client.topics) set.add(t)
  }
  return [...set]
}

function getStats() {
  return {
    ...stats,
    uptimeMs: Date.now() - stats.startedAt,
    wsClientsOpen: wsClients.size,
    subscriptions: [...wsClients].reduce((n, c) => n + c.topics.size, 0),
    activeTopics: activeTopicsUnion(),
    clientContexts: [...wsClients].map((c) => c.context),
    settings: { ...settings },
    calibrations,
    assetsVersion: assetVersion(),
  }
}

function serveAsset(req, res, name) {
  const assets = currentAssets()
  const asset = assets[name]
  if (!asset) return json(res, 404, { error: "asset not found" })
  const etag = `"${asset.sha256}"`
  if (req.headers["if-none-match"] === etag) {
    stats.assetNotModified += 1
    res.writeHead(304, { etag, "cache-control": "no-cache", vary: "Accept-Encoding" })
    res.end()
    return
  }
  const accept = String(req.headers["accept-encoding"] || "")
  let body = asset.buffer
  const headers = {
    "content-type": asset.type,
    etag,
    "cache-control": "no-cache",
    vary: "Accept-Encoding",
  }
  if (accept.includes("br")) {
    body = zlib.brotliCompressSync(asset.buffer)
    headers["content-encoding"] = "br"
  } else if (accept.includes("gzip")) {
    body = zlib.gzipSync(asset.buffer)
    headers["content-encoding"] = "gzip"
  }
  headers["content-length"] = body.length
  stats.assetDownloads += 1
  res.writeHead(200, headers)
  res.end(body)
}

function parseBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8")
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch {
        resolve(null)
      }
    })
  })
}

function internalBatchCall(sub) {
  const method = (sub.method || "GET").toUpperCase()
  const p = String(sub.path || "")
  if (p === "/panels/v1/status") {
    return { status: 200, body: { robotId: ROBOT_ID, status: "ok", assetsVersion: assetVersion(), battery: telemetry.battery, calibrations } }
  }
  if (p === "/panels/v1/settings") {
    if (method === "PATCH") return { status: 200, body: { ...updateSettings(sub.body) } }
    return { status: 200, body: { ...settings } }
  }
  if (p === "/panels/v1/telemetry/latest") return { status: 200, body: telemetrySnapshot() }
  if (p.startsWith("/panels/v1/actions/") && method === "POST") {
    const result = action(p.split("/").pop(), sub.body)
    return result ? { status: 200, body: result } : { status: 404, error: "unknown action" }
  }
  return { status: 404, error: `batch target not found: ${p}` }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
  const origin = req.headers.origin || "*"
  res.setHeader("access-control-allow-origin", origin)
  res.setHeader("access-control-allow-headers", "authorization, content-type, accept, if-none-match")
  res.setHeader("access-control-allow-methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS")
  res.setHeader("access-control-expose-headers", "etag,content-encoding,content-type")
  if (req.method === "OPTIONS") {
    res.writeHead(204)
    res.end()
    return
  }

  stats.totalRequests += 1
  stats.requestCounts[url.pathname] = (stats.requestCounts[url.pathname] || 0) + 1

  try {
    if (url.pathname === "/panels/v1/info" && req.method === "GET") {
      return json(res, 200, info())
    }

    if (url.pathname === "/panels/v1/_test/stats" && req.method === "GET") {
      return json(res, 200, getStats())
    }

    if (url.pathname === "/panels/v1/_test/reset-stats" && req.method === "POST") {
      stats.requestCounts = {}
      stats.totalRequests = 0
      stats.assetDownloads = 0
      stats.assetNotModified = 0
      stats.batchCalls = 0
      stats.batchSubrequestCount = 0
      stats.batchPaths = []
      stats.authFailures = 0
      stats.logins = 0
      stats.wsConnections = 0
      stats.contextUpdates = 0
      stats.eventsSent = 0
      stats.actions = 0
      stats.publishes = 0
      stats.settingsUpdates = 0
      return json(res, 200, { ok: true })
    }

    if (url.pathname === "/panels/v1/auth/login" && req.method === "POST") {
      if (AUTH_MODE !== "account") return json(res, 404, { error: "account auth is disabled" })
      const body = await parseBody(req)
      if (!body || body.username !== ACCOUNT_USER || body.password !== ACCOUNT_PASS) {
        stats.authFailures += 1
        return json(res, 401, { error: "invalid credentials" })
      }
      const token = crypto.randomBytes(18).toString("hex")
      tokens.set(token, Date.now() + 60 * 60 * 1000)
      stats.logins += 1
      return json(res, 200, { token, expiresAt: Date.now() + 60 * 60 * 1000 })
    }

    if (url.pathname === "/panels/v1/_test/expire-tokens" && req.method === "POST") {
      tokens.clear()
      return json(res, 200, { ok: true })
    }

    if (url.pathname === "/panels/v1/_test/bump-assets" && req.method === "POST") {
      versionNumber += 1
      const body = await parseBody(req)
      if (body && typeof body.logMessage === "string") {
        logs.push({ level: "info", message: body.logMessage, ts: Date.now() })
        if (logs.length > 50) logs.shift()
      }
      broadcast({ type: "assets.changed", assetsVersion: assetVersion() })
      return json(res, 200, { assetsVersion: assetVersion() })
    }

    if (url.pathname === "/panels/v1/_test/notification" && req.method === "POST") {
      const body = await parseBody(req)
      broadcast({ type: "notification", message: body?.message || "Test notification", level: body?.level || "info" })
      return json(res, 200, { ok: true })
    }

    if (url.pathname.startsWith("/panels/v1/assets/") && req.method === "GET") {
      if (!checkAuth(req, res, url)) return
      const name = decodeURIComponent(url.pathname.slice("/panels/v1/assets/".length))
      if (name.includes("..") || name.includes("/")) return json(res, 400, { error: "bad asset path" })
      return serveAsset(req, res, name)
    }

    if (!checkAuth(req, res, url)) return

    if (url.pathname === "/panels/v1/manifest" && req.method === "GET") {
      return json(res, 200, manifest())
    }

    if (url.pathname === "/panels/v1/settings") {
      if (req.method === "GET") return json(res, 200, { ...settings })
      if (req.method === "PATCH") {
        const body = await parseBody(req)
        if (!body || typeof body !== "object") return json(res, 400, { error: "invalid body" })
        return json(res, 200, { ...updateSettings(body) })
      }
      return json(res, 405, { error: "method not allowed" })
    }

    if (url.pathname === "/panels/v1/batch" && req.method === "POST") {
      const body = await parseBody(req)
      if (!Array.isArray(body)) return json(res, 400, { error: "batch body must be an array" })
      stats.batchCalls += 1
      stats.batchSubrequestCount += body.length
      stats.batchPaths.push(body.map((b) => b?.path))
      if (stats.batchPaths.length > 100) stats.batchPaths.shift()
      const responses = body.map((sub, index) => {
        const result = internalBatchCall(sub || {})
        return { id: sub?.id ?? `s${index}`, ...result }
      })
      return json(res, 200, responses)
    }

    if (url.pathname === "/panels/v1/status" && req.method === "GET") {
      return json(res, 200, {
        robotId: ROBOT_ID,
        status: "ok",
        assetsVersion: assetVersion(),
        battery: telemetry.battery,
        calibrations,
        uptimeMs: Date.now() - stats.startedAt,
      })
    }

    if (url.pathname.startsWith("/panels/v1/actions/") && req.method === "POST") {
      const name = url.pathname.split("/").pop()
      const body = await parseBody(req)
      const result = action(name, body)
      if (!result) return json(res, 404, { error: "unknown action" })
      return json(res, 200, result)
    }

    if (url.pathname === "/panels/v1/publish" && req.method === "POST") {
      const body = await parseBody(req)
      if (!body || typeof body.topic !== "string") return json(res, 400, { error: "topic required" })
      handlePublish(body.topic, body.payload)
      return json(res, 200, { ok: true })
    }

    if (url.pathname === "/panels/v1/poll" && req.method === "GET") {
      const topics = (url.searchParams.get("topics") || "").split(",").filter(Boolean)
      const values = {}
      for (const topic of topics) {
        if (topic === "telemetry") values[topic] = telemetrySnapshot()
        else if (topic === "panels.logs") values[topic] = logs.slice(-20)
        else if (topic === "camera") values[topic] = camera
      }
      return json(res, 200, { values })
    }

    return json(res, 404, { error: "not found" })
  } catch (error) {
    console.error("demo-robot error", error)
    return json(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
})

// WebSocket endpoint
const wss = new WebSocketServer({ noServer: true })

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
  if (url.pathname !== "/panels/v1/ws") {
    socket.destroy()
    return
  }
  if (!WS_ENABLED) {
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const client = {
      ws,
      authenticated: AUTH_MODE === "none",
      topics: new Set(),
      context: { latencyMode: "full", visibleWidgets: [], activeTopics: [] },
      contextReceived: false,
      lastSent: new Map(),
    }
    wsClients.add(client)
    stats.wsConnections += 1
    ws.on("message", (raw) => {
      let frame
      try {
        frame = JSON.parse(String(raw))
      } catch {
        send(client, { type: "error", message: "invalid JSON frame" })
        return
      }
      if (!frame || typeof frame.type !== "string") return
      if (frame.type === "auth") {
        if (!isValidWsCredential(frame)) {
          stats.authFailures += 1
          send(client, { type: "error", message: "unauthorized" })
          try {
            ws.close(4401, "unauthorized")
          } catch {}
          return
        }
        client.authenticated = true
        return
      }
      if (!client.authenticated) {
        send(client, { type: "error", message: "unauthorized" })
        try {
          ws.close(4401, "unauthorized")
        } catch {}
        return
      }
      switch (frame.type) {
        case "subscribe":
          if (typeof frame.topic === "string") {
            client.topics.add(frame.topic)
            send(client, { type: "subscribed", topic: frame.topic })
          }
          break
        case "unsubscribe":
          if (typeof frame.topic === "string") {
            client.topics.delete(frame.topic)
            send(client, { type: "unsubscribed", topic: frame.topic })
          }
          break
        case "publish":
          if (typeof frame.topic === "string") handlePublish(frame.topic, frame.payload)
          break
        case "client.context":
          if (frame.context && typeof frame.context === "object") {
            client.context = frame.context
            client.contextReceived = true
            stats.contextUpdates += 1
            stats.contextHistory.push(frame.context)
            if (stats.contextHistory.length > 100) stats.contextHistory.shift()
          }
          break
        default:
          break
      }
    })
    ws.on("close", () => {
      wsClients.delete(client)
    })
    ws.on("error", () => {
      wsClients.delete(client)
    })
  })
})

// Telemetry producer
function clientInterval(client) {
  const base = { full: 100, balanced: 250, "low-bandwidth": 1000, minimal: 2500 }[client.context?.latencyMode] || 100
  const override = client.context?.overrides?.maxTelemetryHz
  if (override && override > 0) return Math.max(base, Math.round(1000 / Math.min(override, 60)))
  return base
}

setInterval(() => {
  nextTelemetry()
}, 80)

setInterval(() => {
  const now = Date.now()
  for (const client of wsClients) {
    if (!client.authenticated || client.ws.readyState !== 1) continue
    const interval = clientInterval(client)
    const active = client.contextReceived ? new Set(client.context.activeTopics || []) : null
    for (const topic of client.topics) {
      if (active && !active.has(topic)) continue
      const last = client.lastSent.get(topic) || 0
      if (now - last < interval) continue
      client.lastSent.set(topic, now)
      if (topic === "telemetry") send(client, { type: "event", topic, payload: telemetrySnapshot(), ts: now })
      else if (topic === "panels.logs") send(client, { type: "event", topic, payload: logs.slice(-20), ts: now })
      else if (topic === "camera") send(client, { type: "event", topic, payload: camera, ts: now })
      else send(client, { type: "event", topic, payload: { topic, ts: now }, ts: now })
    }
  }
}, 40)

// UDP beacon for LAN discovery
let udp
if (BROADCAST) {
  udp = dgram.createSocket("udp4")
  const beacon = () =>
    Buffer.from(
      JSON.stringify({
        t: "panels.beacon",
        id: ROBOT_ID,
        name: ROBOT_NAME,
        port: server.address()?.port || PORT,
        host: "127.0.0.1",
        transport: "http",
        protocolVersion: 1,
        assetsVersion: assetVersion(),
        auth: { mode: AUTH_MODE },
        icon: "/panels/v1/assets/icon.svg",
        description: "Reference HTTP+WS robot with Svelte and React widgets",
        capabilities: { ws: WS_ENABLED, batch: true, settings: true, declarativeOnly: false },
        limits: { maxConcurrentRequests: 6, maxTelemetryHz: 60 },
        ttlMs: DISCOVERY_TTL_MS,
      }),
    )
  const sendBeacon = () => {
    const packet = beacon()
    udp.send(packet, DISCOVERY_PORT, "127.0.0.1", () => {})
  }
  udp.bind(() => {
    sendBeacon()
  })
  setInterval(sendBeacon, 500)
}

server.listen(PORT, HOST, () => {
  const addr = server.address()
  console.log(`[demo-robot] listening on http://${HOST}:${typeof addr === "object" && addr ? addr.port : PORT} auth=${AUTH_MODE}`)
})

function shutdown() {
  try {
    if (udp) udp.close()
  } catch {}
  for (const client of wsClients) {
    try {
      client.ws.close()
    } catch {}
  }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 300)
}

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
