import http from "node:http"
import crypto from "node:crypto"
import zlib from "node:zlib"
import fs from "node:fs"
import path from "node:path"
import dgram from "node:dgram"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ASSET_DIR = path.join(__dirname, "public", "assets")

const PORT = Number(process.env.PORT || 4102)
const HOST = process.env.HOST || "127.0.0.1"
const DISCOVERY_PORT = Number(process.env.DISCOVERY_PORT || 47777)
const BROADCAST = process.env.BROADCAST !== "0"
const DISCOVERY_TTL_MS = Number(process.env.DISCOVERY_TTL_MS || 2000)
const SIMULATE_LATENCY_MS = Number(process.env.SIMULATE_LATENCY_MS || 12)
const ASSETS_BASE_URL = process.env.EXTERNAL_ASSETS_BASE_URL || undefined
const ASSETS_VERSION = process.env.ASSETS_VERSION || "mcu-1"
const MAX_CONCURRENT = 2

const ROBOT_ID = "mcu-robot"
const ROBOT_NAME = "Pico Sensor Node"

let tick = 0
const state = {
  led: false,
  speed: 0,
  lastCommand: null,
  settings: { sampleRate: 2, ledEnabled: true, mode: "low-power", nodeName: "Pico-01" },
  httpActive: 0,
  httpPeak: 0,
  concurrencyViolations: 0,
}

const stats = {
  startedAt: Date.now(),
  requestCounts: {},
  totalRequests: 0,
  pollRequests: 0,
  assetDownloads: 0,
  assetNotModified: 0,
  publishes: 0,
  settingsUpdates: 0,
  batchAttempts: 0,
  httpPeak: 0,
  concurrencyViolations: 0,
  lastCommand: null,
  publishHistory: [],
  pollTopics: {},
}

const ASSET_FILES = {
  "icon.svg": { file: "icon.svg", type: "image/svg+xml", kind: "icon" },
  "mcu-theme.css": { file: "mcu-theme.css", type: "text/css", kind: "style" },
}

function currentAssets() {
  const out = {}
  for (const [name, info] of Object.entries(ASSET_FILES)) {
    const full = path.join(ASSET_DIR, info.file)
    if (!fs.existsSync(full)) continue
    const buffer = fs.readFileSync(full)
    out[name] = {
      ...info,
      buffer,
      sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
    }
  }
  return out
}

function info() {
  return {
    id: ROBOT_ID,
    name: ROBOT_NAME,
    icon: "/panels/v1/assets/icon.svg",
    description: "Simulated RP2040-W sensor node (zero-JS declarative UI)",
    transport: "http",
    protocolVersion: 1,
    assetsVersion: ASSETS_VERSION,
    auth: { mode: "none" },
    capabilities: { ws: false, batch: false, settings: true, declarativeOnly: true },
    limits: { maxConcurrentRequests: MAX_CONCURRENT, maxTelemetryHz: 5 },
  }
}

function manifest() {
  const assets = currentAssets()
  return {
    assetsVersion: ASSETS_VERSION,
    ...(ASSETS_BASE_URL ? { assetsBaseUrl: ASSETS_BASE_URL } : {}),
    assets: Object.entries(assets).map(([name, a]) => ({
      path: `/panels/v1/assets/${name}`,
      sha256: a.sha256,
      kind: a.kind,
      size: a.buffer.length,
    })),
    widgets: [
      {
        id: "mcu-telemetry",
        name: "Sensor KPI",
        builtin: "telemetry",
        config: {
          title: "Sensor KPI",
          topic: "sensors",
          metrics: [
            { key: "temperature", label: "Temp", unit: "°C" },
            { key: "humidity", label: "Humidity", unit: "%" },
            { key: "voltage", label: "Voltage", unit: "V" },
            { key: "led", label: "LED" },
          ],
        },
        minW: 3,
        minH: 2,
        topics: ["sensors"],
      },
      {
        id: "mcu-plot",
        name: "Temperature Plot",
        builtin: "plot",
        config: {
          title: "Temperature history",
          topic: "sensors",
          field: "temperature",
          unit: "°C",
          min: 15,
          max: 40,
          samples: 40,
        },
        minW: 3,
        minH: 3,
        topics: ["sensors"],
      },
      {
        id: "mcu-controls",
        name: "Device Controls",
        builtin: "controls",
        config: {
          title: "Controls",
          actions: [
            { label: "Toggle LED", topic: "command", payload: { led: "toggle" } },
            { label: "Beep", topic: "command", payload: { beep: true } },
            { label: "Calibrate", topic: "command", payload: { calibrate: true } },
          ],
        },
        minW: 3,
        minH: 2,
      },
      {
        id: "mcu-joystick",
        name: "Drive Joystick",
        builtin: "joystick",
        config: { title: "Drive", topic: "drive" },
        minW: 3,
        minH: 3,
      },
    ],
    navlets: [
      { id: "workspaces", name: "Workspaces", builtin: "workspaces" },
      { id: "connection", name: "Robot Status", builtin: "connection" },
      {
        id: "mcu-badge",
        name: "Voltage Badge",
        builtin: "badge",
        config: { label: "MCU", topic: "sensors", field: "voltage", unit: "V" },
        topics: ["sensors"],
      },
    ],
    templates: [
      {
        name: "MCU Dashboard",
        widgets: [
          { x: 0, y: 0, w: 4, h: 3, widgets: [{ widgetID: "mcu-telemetry" }] },
          { x: 4, y: 0, w: 4, h: 3, widgets: [{ widgetID: "mcu-plot" }] },
          { x: 8, y: 0, w: 4, h: 2, widgets: [{ widgetID: "mcu-controls" }] },
          { x: 8, y: 2, w: 4, h: 4, widgets: [{ widgetID: "mcu-joystick" }] },
        ],
        navlets: [
          { navletID: "workspaces" },
          { navletID: "connection" },
          { navletID: "mcu-badge" },
        ],
      },
    ],
    settingsSchema: {
      sections: [
        {
          id: "node",
          title: "Node",
          fields: [
            { key: "sampleRate", label: "Sample rate (Hz)", type: "range", min: 1, max: 5, step: 1, default: 2 },
            { key: "ledEnabled", label: "LED enabled", type: "boolean", default: true },
            {
              key: "mode",
              label: "Power mode",
              type: "select",
              options: [
                { label: "Low power", value: "low-power" },
                { label: "Balanced", value: "balanced" },
                { label: "Max", value: "max" },
              ],
              default: "low-power",
            },
            { key: "nodeName", label: "Node name", type: "string", default: "Pico-01" },
            { key: "reboot", label: "Reboot node", type: "action" },
          ],
        },
      ],
    },
  }
}

function sensorSnapshot() {
  tick += 1
  return {
    temperature: Math.round((24 + Math.sin(tick / 6) * 4) * 10) / 10,
    humidity: Math.round((48 + Math.cos(tick / 8) * 6) * 10) / 10,
    voltage: Math.round((3.3 - (tick % 5) * 0.01) * 100) / 100,
    led: state.led,
    speed: state.speed,
    sampleRate: state.settings.sampleRate,
    ts: Date.now(),
  }
}

function json(res, status, data, extra = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extra,
  })
  res.end(body)
}

function serveAsset(req, res, name) {
  const asset = currentAssets()[name]
  if (!asset) return json(res, 404, { error: "asset not found" })
  const etag = `"${asset.sha256}"`
  if (req.headers["if-none-match"] === etag) {
    stats.assetNotModified += 1
    res.writeHead(304, { etag, "cache-control": "no-cache", vary: "Accept-Encoding" })
    res.end()
    return
  }
  let body = asset.buffer
  const headers = { "content-type": asset.type, etag, "cache-control": "no-cache", vary: "Accept-Encoding" }
  const accept = String(req.headers["accept-encoding"] || "")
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

function delay(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
  res.setHeader("access-control-allow-origin", req.headers.origin || "*")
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

  if (url.pathname === "/panels/v1/info" && req.method === "GET") {
    return json(res, 200, info())
  }
  if (url.pathname === "/panels/v1/_test/stats" && req.method === "GET") {
    return json(res, 200, {
      ...stats,
      httpPeak: state.httpPeak,
      concurrencyViolations: state.concurrencyViolations,
      active: state.httpActive,
      settings: { ...state.settings },
      ledger: state.led,
      lastCommand: state.lastCommand,
      lastPublish: state.lastCommand,
    })
  }
  if (url.pathname === "/panels/v1/_test/reset-stats" && req.method === "POST") {
    stats.requestCounts = {}
    stats.totalRequests = 0
    stats.pollRequests = 0
    stats.assetDownloads = 0
    stats.assetNotModified = 0
    stats.publishes = 0
    stats.settingsUpdates = 0
    state.httpPeak = 0
    state.concurrencyViolations = 0
    return json(res, 200, { ok: true })
  }

  if (url.pathname === "/panels/v1/auth/login" && req.method === "POST") {
    return json(res, 404, { error: "auth disabled on MCU example" })
  }

  // Simulate a constrained lwIP socket stack: measure overlap on real robot endpoints.
  const limited = !url.pathname.startsWith("/panels/v1/_test") && url.pathname !== "/panels/v1/info"
  if (limited) {
    state.httpActive += 1
    state.httpPeak = Math.max(state.httpPeak, state.httpActive)
    stats.httpPeak = Math.max(stats.httpPeak, state.httpActive)
    if (state.httpActive > MAX_CONCURRENT) {
      state.concurrencyViolations += 1
      stats.concurrencyViolations += 1
    }
    if (SIMULATE_LATENCY_MS > 0) await delay(SIMULATE_LATENCY_MS)
  }
  try {
    if (url.pathname === "/panels/v1/manifest" && req.method === "GET") {
      return json(res, 200, manifest())
    }
    if (url.pathname.startsWith("/panels/v1/assets/") && req.method === "GET") {
      const name = decodeURIComponent(url.pathname.slice("/panels/v1/assets/".length))
      if (name.includes("..") || name.includes("/")) return json(res, 400, { error: "bad asset path" })
      return serveAsset(req, res, name)
    }
    if (url.pathname === "/panels/v1/settings") {
      if (req.method === "GET") return json(res, 200, { ...state.settings })
      if (req.method === "PATCH") {
        const body = await parseBody(req)
        if (!body || typeof body !== "object") return json(res, 400, { error: "invalid body" })
        for (const [k, v] of Object.entries(body)) {
          if (k in state.settings) state.settings[k] = v
        }
        stats.settingsUpdates += 1
        return json(res, 200, { ...state.settings })
      }
      return json(res, 405, { error: "method not allowed" })
    }
    if (url.pathname === "/panels/v1/batch") {
      stats.batchAttempts += 1
      return json(res, 405, { error: "batching disabled on MCU tier" })
    }
    if (url.pathname === "/panels/v1/poll" && req.method === "GET") {
      stats.pollRequests += 1
      const topics = (url.searchParams.get("topics") || "sensors").split(",").filter(Boolean)
      const values = {}
      for (const topic of topics) {
        stats.pollTopics[topic] = (stats.pollTopics[topic] || 0) + 1
        if (topic === "sensors") values[topic] = sensorSnapshot()
        else if (topic === "panels.logs") {
          values[topic] = [{ level: "info", message: `MCU tick ${tick}`, ts: Date.now() }]
        } else if (topic === "drive") {
          values[topic] = { speed: state.speed, led: state.led, ts: Date.now() }
        }
      }
      return json(res, 200, { values })
    }
    if (url.pathname === "/panels/v1/publish" && req.method === "POST") {
      const body = await parseBody(req)
      if (!body || typeof body.topic !== "string") return json(res, 400, { error: "topic required" })
      stats.publishes += 1
      state.lastCommand = { topic: body.topic, payload: body.payload, ts: Date.now() }
      stats.lastCommand = state.lastCommand
      stats.publishHistory.push(state.lastCommand)
      if (stats.publishHistory.length > 100) stats.publishHistory.shift()
      if (body.payload && typeof body.payload === "object") {
        const p = body.payload
        if (p.led === "toggle") state.led = !state.led
        if (typeof p.led === "boolean") state.led = p.led
        if (typeof p.x === "number" || typeof p.y === "number") {
          state.speed = Math.round(Math.hypot(Number(p.x) || 0, Number(p.y) || 0) * 100) / 100
        }
      }
      return json(res, 200, { ok: true, topic: body.topic })
    }
    if (url.pathname.startsWith("/panels/v1/actions/") && req.method === "POST") {
      const actionName = url.pathname.split("/").pop()
      if (actionName === "reboot") {
        stats.actions = (stats.actions || 0) + 1
        return json(res, 200, { ok: true, action: "reboot", ts: Date.now() })
      }
      return json(res, 404, { error: "unknown action" })
    }
    if (url.pathname === "/panels/v1/status" && req.method === "GET") {
      return json(res, 200, { robotId: ROBOT_ID, status: "ok", assetsVersion: ASSETS_VERSION, ...sensorSnapshot() })
    }
    return json(res, 404, { error: "not found" })
  } catch (error) {
    return json(res, 500, { error: error instanceof Error ? error.message : String(error) })
  } finally {
    if (limited) state.httpActive -= 1
  }
})

let udp
if (BROADCAST) {
  udp = dgram.createSocket("udp4")
  const packet = () =>
    Buffer.from(
      JSON.stringify({
        t: "panels.beacon",
        id: ROBOT_ID,
        name: ROBOT_NAME,
        port: server.address()?.port || PORT,
        host: "127.0.0.1",
        transport: "http",
        protocolVersion: 1,
        assetsVersion: ASSETS_VERSION,
        auth: { mode: "none" },
        icon: "/panels/v1/assets/icon.svg",
        description: "Simulated RP2040-W sensor node",
        capabilities: { ws: false, batch: false, settings: true, declarativeOnly: true },
        limits: { maxConcurrentRequests: MAX_CONCURRENT, maxTelemetryHz: 5 },
        ttlMs: DISCOVERY_TTL_MS,
      }),
    )
  const sendBeacon = () => udp.send(packet(), DISCOVERY_PORT, "127.0.0.1", () => {})
  udp.bind(() => sendBeacon())
  setInterval(sendBeacon, 500)
}

server.listen(PORT, HOST, () => {
  const addr = server.address()
  console.log(`[mcu-robot] listening on http://${HOST}:${typeof addr === "object" && addr ? addr.port : PORT}`)
})

function shutdown() {
  try {
    if (udp) udp.close()
  } catch {}
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 300)
}
process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
