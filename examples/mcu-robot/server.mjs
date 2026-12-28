import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startPanelsNodeServer } from "@panels/sdk/server/node"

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
const ROBOT_EDITION = process.env.ROBOT_EDITION || "MCU Edition"

let tick = 0
const state = {
  led: false,
  speed: 0,
  lastCommand: null,
}

const settings = { sampleRate: 2, ledEnabled: true, mode: "low-power", nodeName: "Pico-01" }
const SETTINGS_KEYS = new Set(Object.keys(settings))

const custom = {
  pollRequests: 0,
  actions: 0,
  pollTopics: {},
  publishHistory: [],
  httpPeak: 0,
  concurrencyViolations: 0,
  active: 0,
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
    edition: ROBOT_EDITION,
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
    sampleRate: settings.sampleRate,
    ts: Date.now(),
  }
}

function delay(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()
}

function updateSettings(patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (SETTINGS_KEYS.has(k)) settings[k] = v
  }
  return { ...settings }
}

function handlePublish(topic, payload) {
  const command = { topic, payload, ts: Date.now() }
  state.lastCommand = command
  custom.publishHistory.push(command)
  if (custom.publishHistory.length > 100) custom.publishHistory.shift()
  if (payload && typeof payload === "object") {
    if (payload.led === "toggle") state.led = !state.led
    if (typeof payload.led === "boolean") state.led = payload.led
    if (typeof payload.x === "number" || typeof payload.y === "number") {
      state.speed = Math.round(Math.hypot(Number(payload.x) || 0, Number(payload.y) || 0) * 100) / 100
    }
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
  ws: false,
  info,
  manifest,
  settings: {
    values: () => ({ ...settings }),
    update: (patch) => updateSettings(patch),
  },
  assets: assetsProvider,
  auth: { mode: "none" },
  topics: {
    sensors: () => {
      custom.pollTopics.sensors = (custom.pollTopics.sensors || 0) + 1
      return sensorSnapshot()
    },
    "panels.logs": () => {
      custom.pollTopics["panels.logs"] = (custom.pollTopics["panels.logs"] || 0) + 1
      return [{ level: "info", message: `MCU tick ${tick}`, ts: Date.now() }]
    },
    drive: () => {
      custom.pollTopics.drive = (custom.pollTopics.drive || 0) + 1
      return { speed: state.speed, led: state.led, ts: Date.now() }
    },
  },
  onPublish: (topic, payload) => handlePublish(topic, payload),
  around: async ({ path: requestPath }, next) => {
    const limited =
      !requestPath.startsWith("/panels/v1/_test") && requestPath !== "/panels/v1/info"
    if (limited) {
      custom.active += 1
      custom.httpPeak = Math.max(custom.httpPeak, custom.active)
      if (custom.active > MAX_CONCURRENT) custom.concurrencyViolations += 1
      if (requestPath === "/panels/v1/poll") custom.pollRequests += 1
      if (SIMULATE_LATENCY_MS > 0) await delay(SIMULATE_LATENCY_MS)
    }
    try {
      return await next()
    } finally {
      if (limited) custom.active -= 1
    }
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
          pollRequests: custom.pollRequests,
          httpPeak: custom.httpPeak,
          concurrencyViolations: custom.concurrencyViolations,
          active: custom.active,
          pollTopics: { ...custom.pollTopics },
          actions: custom.actions,
          publishHistory: custom.publishHistory,
          lastCommand: state.lastCommand,
          lastPublish: state.lastCommand,
          settings: { ...settings },
          ledger: state.led,
          batchAttempts: robot.stats.batchAttempts,
        },
      }),
    },
    {
      path: "/panels/v1/_test/reset-stats",
      method: "POST",
      public: true,
      handler: () => {
        robot.resetStats()
        custom.pollRequests = 0
        custom.httpPeak = 0
        custom.concurrencyViolations = 0
        custom.httpPeak = 0
        return { status: 200, body: { ok: true } }
      },
    },
    {
      path: "/panels/v1/status",
      method: "GET",
      handler: () => ({
        status: 200,
        body: { robotId: ROBOT_ID, status: "ok", assetsVersion: ASSETS_VERSION, ...sensorSnapshot() },
      }),
    },
    {
      path: "/panels/v1/actions/*",
      method: "POST",
      handler: ({ path: requestPath }) => {
        const actionName = requestPath.split("/").pop()
        if (actionName === "reboot") {
          custom.actions += 1
          return { status: 200, body: { ok: true, action: "reboot", ts: Date.now() } }
        }
        return { status: 404, body: { error: "unknown action" } }
      },
    },
  ],
})
robot = running.robot

console.log(`[mcu-robot] listening on ${running.url}`)

async function shutdown() {
  await running.close()
  process.exit(0)
}

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
