import { describe, expect, it } from "vitest"
import {
  PANELS_API_VERSION,
  ProtocolValidationError,
  assertValidInfo,
  assertValidManifest,
  assertValidSettingsSchema,
  assertValidWsFrame,
  validateDeclarativeConfig,
  validateInfo,
  validateManifest,
  validateSettingsSchema,
  validateWsFrame,
} from "../src/index"

const info = {
  id: "robot-01",
  name: "Rover Alpha",
  edition: "Rover Edition",
  icon: "/panels/v1/assets/icon.svg",
  transport: "http",
  protocolVersion: 1,
  assetsVersion: "v1",
  auth: { mode: "none" },
  capabilities: { ws: true, batch: true, settings: true, declarativeOnly: false },
  limits: { maxConcurrentRequests: 6, maxTelemetryHz: 60 },
}

describe("protocol schema validation", () => {
  it("accepts a valid /info payload", () => {
    const res = validateInfo(info)
    expect(res.valid).toBe(true)
    expect(res.errors).toEqual([])
    expect(assertValidInfo(info).id).toBe("robot-01")
  })

  it("rejects malformed info with actionable errors", () => {
    const res = validateInfo({ ...info, id: "", auth: { mode: "magic" }, limits: { maxConcurrentRequests: 0 } })
    expect(res.valid).toBe(false)
    expect(res.errors.join(" ")).toContain("id")
    expect(res.errors.join(" ")).toContain("auth.mode")
    expect(res.errors.join(" ")).toContain("maxConcurrentRequests")
    expect(() => assertValidInfo({})).toThrow(ProtocolValidationError)
  })

  it("requires a non-empty robot edition", () => {
    const { edition: _edition, ...missing } = info
    expect(validateInfo(missing).errors).toContain("edition must be a non-empty string")
    expect(validateInfo({ ...info, edition: "" }).valid).toBe(false)
    expect(validateInfo({ ...info, edition: "   " }).valid).toBe(false)
    expect(() => assertValidInfo(missing)).toThrow(ProtocolValidationError)
  })

  it("validates manifests with custom and declarative components", () => {
    const manifest = {
      assetsVersion: "v1",
      assets: [
        { path: "/panels/v1/assets/bundle.js", kind: "bundle", sha256: "a".repeat(64) },
        { path: "/panels/v1/assets/icon.svg", kind: "icon" },
      ],
      widgets: [
        { id: "demo-svelte", name: "Demo", entry: "/panels/v1/assets/bundle.js", mountName: "mount", minW: 3, minH: 2 },
        { id: "telemetry", name: "Telemetry", builtin: "telemetry", config: { title: "Metrics", topics: ["telemetry"] } },
      ],
      navlets: [
        { id: "workspaces", name: "Workspaces", builtin: "workspaces" },
        { id: "badge", name: "Badge", builtin: "badge", config: { title: "CPU", topic: "telemetry" } },
      ],
      templates: [
        {
          name: "Default",
          widgets: [{ x: 0, y: 0, w: 4, h: 3, widgets: [{ widgetID: "demo-svelte" }] }],
          navlets: [{ navletID: "workspaces" }],
        },
      ],
      settingsSchema: {
        sections: [
          {
            id: "drive",
            title: "Drive",
            fields: [
              { key: "enabled", label: "Enabled", type: "boolean", default: true },
              { key: "speed", label: "Speed", type: "range", min: 0, max: 100, default: 50 },
              { key: "mode", label: "Mode", type: "select", options: [{ label: "Auto", value: "auto" }] },
              { key: "reset", label: "Reset", type: "action" },
            ],
          },
        ],
      },
    }
    expect(validateManifest(manifest).valid).toBe(true)
    expect(assertValidManifest(manifest).widgets).toHaveLength(2)
  })

  it("rejects invalid package/bundle references and duplicate ids", () => {
    const res = validateManifest({
      assetsVersion: "v1",
      assets: [{ path: "relative.js", kind: "bundle", sha256: "nope" }],
      widgets: [
        { id: "a", name: "A", builtin: "telemetry" },
        { id: "a", name: "B", builtin: "telemetry" },
        { id: "c", name: "C", entry: "https://evil/x.js" },
      ],
      navlets: [],
      templates: [],
    })
    expect(res.valid).toBe(false)
    expect(res.errors.join(" ")).toContain("assets[0].path")
    expect(res.errors.join(" ")).toContain("sha256")
    expect(res.errors.join(" ")).toContain("duplicate widget id")
    expect(res.errors.join(" ")).toContain("entry must point under")
  })

  it("validates settings schemas including unique keys and field constraints", () => {
    const valid = {
      sections: [
        {
          id: "s",
          title: "S",
          fields: [
            { key: "k", label: "K", type: "number", min: 0, max: 10 },
            { key: "sel", label: "Sel", type: "select", options: [{ label: "One", value: 1 }] },
          ],
        },
      ],
    }
    expect(validateSettingsSchema(valid).valid).toBe(true)
    expect(assertValidSettingsSchema(valid).sections).toHaveLength(1)

    const invalid = {
      sections: [
        {
          id: "s",
          title: "S",
          fields: [
            { key: "dup", label: "A", type: "string" },
            { key: "dup", label: "B", type: "string" },
            { key: "r", label: "R", type: "range", min: 10, max: 1 },
            { key: "sel", label: "Sel", type: "select", options: [] },
            { key: "act", label: "Act", type: "action", default: "x" },
          ],
        },
      ],
    }
    const res = validateSettingsSchema(invalid)
    expect(res.valid).toBe(false)
    expect(res.errors.join(" ")).toContain("duplicate settings key")
    expect(res.errors.join(" ")).toContain("range requires min < max")
    expect(res.errors.join(" ")).toContain("select requires non-empty options")
    expect(res.errors.join(" ")).toContain("action fields cannot have a default")
  })

  it("validates declarative widget configs", () => {
    expect(validateDeclarativeConfig({ title: "X", topics: ["a"], threshold: 3 }).valid).toBe(true)
    expect(validateDeclarativeConfig({ metrics: [{ key: "temp", label: "Temp", unit: "C" }] }).valid).toBe(true)
    expect(validateDeclarativeConfig({ bad: () => 1 }).valid).toBe(false)
    expect(validateDeclarativeConfig({ bad: Number.NaN }).valid).toBe(false)
    expect(validateDeclarativeConfig("nope").valid).toBe(false)
  })

  it("validates WS frames in both directions", () => {
    const validFrames = [
      { type: "subscribe", topic: "telemetry" },
      { type: "unsubscribe", topic: "telemetry" },
      { type: "publish", topic: "control", payload: { speed: 1 } },
      { type: "client.context", context: { latencyMode: "balanced", visibleWidgets: ["a"], activeTopics: ["telemetry"] } },
      { type: "event", topic: "telemetry", payload: {} },
      { type: "assets.changed", assetsVersion: "v2" },
      { type: "settings.changed", settings: { speed: 2 } },
      { type: "notification", message: "hi", level: "warning" },
      { type: "subscribed", topic: "x" },
      { type: "error", message: "bad" },
    ]
    for (const frame of validFrames) {
      const res = validateWsFrame(frame)
      expect(res.valid, `${JSON.stringify(frame)}: ${res.errors.join(", ")}`).toBe(true)
      expect(assertValidWsFrame(frame).type).toBe(frame.type)
    }
    expect(validateWsFrame({ type: "subscribe" }).valid).toBe(false)
    expect(validateWsFrame({ type: "assets.changed" }).valid).toBe(false)
    expect(validateWsFrame({ type: "unknown" }).valid).toBe(false)
    expect(validateWsFrame({ type: "client.context", context: { latencyMode: "turbo", visibleWidgets: [], activeTopics: [] } }).valid).toBe(false)
  })

  it("rejects invalid robot ids, asset traversal, duplicates and unlisted entries", () => {
    expect(validateInfo({ ...info, id: "../evil" }).valid).toBe(false)
    expect(validateInfo({ ...info, id: "robot with spaces" }).valid).toBe(false)
    expect(validateInfo({ ...info, id: "" }).valid).toBe(false)
    expect(validateInfo({ ...info, id: "robot-01_a.ok" }).valid).toBe(true)

    const baseManifest = {
      assetsVersion: "v1",
      assets: [
        { path: "/panels/v1/assets/a.js", kind: "bundle" },
        { path: "/panels/v1/assets/a.js", kind: "bundle" },
        { path: "/panels/v1/assets/../secret.js", kind: "static" },
      ],
      widgets: [{ id: "w", name: "W", entry: "/panels/v1/assets/missing.js" }],
      navlets: [],
      templates: [],
    }
    const res = validateManifest(baseManifest)
    expect(res.valid).toBe(false)
    expect(res.errors.join(" ")).toContain("duplicate asset path")
    expect(res.errors.join(" ")).toContain("without traversal")
    expect(res.errors.join(" ")).toContain("not listed in assets")

    expect(
      validateManifest({ ...baseManifest, assets: [], widgets: [], assetsBaseUrl: "ftp://x/y" }).errors.join(" "),
    ).toContain("http or https")

    const badConfig = validateManifest({
      assetsVersion: "v1",
      assets: [{ path: "/panels/v1/assets/a.js", kind: "bundle" }],
      widgets: [{ id: "w", name: "W", builtin: "telemetry", config: { bad: () => 1 } }],
      navlets: [],
      templates: [],
    })
    expect(badConfig.valid).toBe(false)
  })

  it("requires client.context context payloads", () => {
    expect(validateWsFrame({ type: "client.context" }).valid).toBe(false)
    expect(
      validateWsFrame({
        type: "client.context",
        context: { latencyMode: "full", visibleWidgets: [1], activeTopics: [] },
      }).valid,
    ).toBe(false)
  })

  it("pins the API version", () => {
    expect(PANELS_API_VERSION).toBe(1)
  })
})
