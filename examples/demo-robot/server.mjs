import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startPanelsNodeServer } from "@panels/sdk/server/node"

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
const ROBOT_EDITION = process.env.ROBOT_EDITION || "Demo Edition"

let versionNumber = 1
const assetVersion = () => `v${versionNumber}`

const telemetry = { battery: 87, speed: 0.4, mode: "auto", online: true, rev: assetVersion(), ts: Date.now() }
const logs = [{ level: "info", message: "Demo robot booted", ts: Date.now() }]
const camera = { frame: 0, width: 320, height: 240, ts: Date.now() }
let calibrations = 0
let tick = 0
const custom = { actions: 0, lastAction: null }

const settings = {
  enabled: true,
  maxSpeed: 4.5,
  playbackRate: 10,
  mode: "auto",
  label: "Demo Rover",
}
const SETTINGS_KEYS = new Set(Object.keys(settings))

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
    edition: ROBOT_EDITION,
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

function updateSettings(patch) {
  for (const [key, value] of Object.entries(patch || {})) {
    if (!SETTINGS_KEYS.has(key)) continue
    settings[key] = value
  }
  return { ...settings }
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v))
}

function nextTelemetry() {
  tick += 1
  telemetry.battery = Math.round((84 + Math.sin(tick / 9) * 6) * 10) / 10
  telemetry.speed = Math.round(settings.maxSpeed * (0.2 + 0.15 * Math.sin(tick / 5)) * 100) / 100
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
  custom.actions += 1
  custom.lastAction = { name, body, count: calibrations, ts: Date.now() }
  logs.push({ level: "info", message: `Calibration #${calibrations} started`, ts: Date.now() })
  if (logs.length > 50) logs.shift()
  return { ok: true, action: name, count: calibrations }
}

function handlePublish(topic, payload) {
  if (topic === "control" && payload && typeof payload === "object") {
    if (typeof payload.speed === "number") telemetry.speed = payload.speed
    if (typeof payload.enabled === "boolean") settings.enabled = payload.enabled
  }
  if (topic === "panels.logs" && payload) {
    logs.push(
      typeof payload === "string"
        ? { level: "info", message: payload, ts: Date.now() }
        : { ts: Date.now(), ...payload },
    )
    if (logs.length > 50) logs.shift()
  }
}

const assetsProvider = () => {
  const out = {}
  for (const [name, asset] of Object.entries(currentAssets())) {
    out[name] = {
      content: asset.buffer,
      contentType: asset.type,
      kind: asset.kind,
      sha256: asset.sha256,
      etag: `"${asset.sha256}"`,
    }
  }
  return out
}

let robot
const running = await startPanelsNodeServer({
  host: HOST,
  port: PORT,
  ws: WS_ENABLED,
  info,
  manifest,
  settings: {
    values: () => ({ ...settings }),
    update: (patch) => updateSettings(patch),
  },
  assets: assetsProvider,
  auth: {
    mode: AUTH_MODE,
    key: API_KEY,
    username: ACCOUNT_USER,
    password: ACCOUNT_PASS,
    tokenTtlMs: 60 * 60 * 1000,
  },
  topics: {
    telemetry: () => telemetrySnapshot(),
    "panels.logs": () => logs.slice(-20),
    camera: () => camera,
  },
  onPublish: (topic, payload) => handlePublish(topic, payload),
  onSettingsChange: (_settings, patch) => {
    logs.push({
      level: "info",
      message: `Settings updated: ${Object.keys(patch || {}).join(", ")}`,
      ts: Date.now(),
    })
    if (logs.length > 50) logs.shift()
  },
  discovery: {
    enabled: BROADCAST,
    port: DISCOVERY_PORT,
    targetAddress: "127.0.0.1",
    intervalMs: 500,
    ttlMs: DISCOVERY_TTL_MS,
  },
  routes: [
    {
      path: "/panels/v1/_test/stats",
      method: "GET",
      public: true,
      handler: () => ({
        status: 200,
        body: {
          ...robot.statsSnapshot(),
          actions: custom.actions,
          lastAction: custom.lastAction,
          calibrations,
          assetsVersion: assetVersion(),
        },
      }),
    },
    {
      path: "/panels/v1/_test/reset-stats",
      method: "POST",
      public: true,
      handler: () => {
        robot.resetStats()
        custom.actions = 0
        custom.lastAction = null
        return { status: 200, body: { ok: true } }
      },
    },
    {
      path: "/panels/v1/_test/expire-tokens",
      method: "POST",
      public: true,
      handler: () => {
        robot.expireTokens()
        return { status: 200, body: { ok: true } }
      },
    },
    {
      path: "/panels/v1/_test/bump-assets",
      method: "POST",
      public: true,
      handler: ({ body }) => {
        versionNumber += 1
        if (body && typeof body.logMessage === "string") {
          logs.push({ level: "info", message: body.logMessage, ts: Date.now() })
          if (logs.length > 50) logs.shift()
        }
        robot.broadcast({ type: "assets.changed", assetsVersion: assetVersion() })
        return { status: 200, body: { assetsVersion: assetVersion() } }
      },
    },
    {
      path: "/panels/v1/_test/notification",
      method: "POST",
      public: true,
      handler: ({ body }) => {
        robot.notify(body?.message || "Test notification", body?.level || "info")
        return { status: 200, body: { ok: true } }
      },
    },
    {
      path: "/panels/v1/status",
      method: "GET",
      handler: () => ({
        status: 200,
        body: {
          robotId: ROBOT_ID,
          status: "ok",
          assetsVersion: assetVersion(),
          battery: telemetry.battery,
          calibrations,
          uptimeMs: Date.now() - robot.stats.startedAt,
        },
      }),
    },
    {
      path: "/panels/v1/telemetry/latest",
      method: "GET",
      handler: () => ({ status: 200, body: telemetrySnapshot() }),
    },
    {
      path: "/panels/v1/actions/*",
      method: "POST",
      handler: ({ path: requestPath, body }) => {
        const name = requestPath.split("/").pop()
        const result = action(name, body)
        if (!result) return { status: 404, body: { error: "unknown action" } }
        return { status: 200, body: result }
      },
    },
  ],
})
robot = running.robot

setInterval(() => {
  nextTelemetry()
}, 80)

setInterval(() => {
  if (robot.statsSnapshot().wsClientsOpen === 0) return
  robot.emitEvent("telemetry", telemetrySnapshot(), { throttle: true })
  robot.emitEvent("panels.logs", logs.slice(-20), { throttle: true })
  robot.emitEvent("camera", camera, { throttle: true })
}, 40)

console.log(
  `[demo-robot] listening on ${running.url} auth=${AUTH_MODE}`,
)

async function shutdown() {
  await running.close()
  process.exit(0)
}

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)

void clamp
