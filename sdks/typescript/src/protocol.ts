import type {
  AssetEntry,
  BatchRequest,
  BatchResponse,
  ClientContext,
  NavletManifest,
  RobotInfo,
  RobotManifest,
  SettingsField,
  SettingsSchema,
  SettingsSection,
  TemplateDef,
  WidgetManifest,
  WsFrame,
} from "./types.ts"
import { PANELS_API_VERSION } from "./types.ts"

export interface ValidationResult<T> {
  valid: boolean
  errors: string[]
  value?: T
}

export class ProtocolValidationError extends Error {
  errors: string[]
  constructor(kind: string, errors: string[]) {
    super(`Invalid ${kind}: ${errors.join("; ")}`)
    this.name = "ProtocolValidationError"
    this.errors = errors
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0
const isNonEmptyStr = isStr
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const isPosNum = (v: unknown): v is number => isNum(v) && v > 0
const isBool = (v: unknown): v is boolean => typeof v === "boolean"
const isInt = (v: unknown): v is number => isNum(v) && Number.isInteger(v)
const isRobotId = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 128 &&
  v !== "." &&
  v !== ".." &&
  !v.includes("..") &&
  /^[A-Za-z0-9._-]+$/.test(v)
const isAssetPath = (v: unknown): v is string =>
  typeof v === "string" &&
  v.startsWith("/panels/v1/assets/") &&
  !v.includes("..") &&
  !v.includes("//") &&
  !v.includes("\\") &&
  v.length > "/panels/v1/assets/".length

function result<T>(errors: string[], value?: T): ValidationResult<T> {
  return errors.length ? { valid: false, errors } : { valid: true, errors: [], value }
}

export function validateInfo(input: unknown): ValidationResult<RobotInfo> {
  const errors: string[] = []
  if (!isObj(input)) return result(["info must be an object"])
  if (!isRobotId(input.id))
    errors.push("id must be a non-empty robot id using letters, digits, '.', '_' or '-'")
  if (!isStr(input.name)) errors.push("name must be a non-empty string")
  if (typeof input.edition !== "string" || input.edition.trim().length === 0)
    errors.push("edition must be a non-empty string")
  if (input.icon !== undefined && typeof input.icon !== "string") errors.push("icon must be a string")
  if (input.description !== undefined && typeof input.description !== "string")
    errors.push("description must be a string")
  if (!isStr(input.transport)) errors.push("transport must be a non-empty string")
  if (!isInt(input.protocolVersion) || (input.protocolVersion as number) < 1)
    errors.push("protocolVersion must be a positive integer")
  if (!isStr(input.assetsVersion)) errors.push("assetsVersion must be a non-empty string")

  if (!isObj(input.auth)) errors.push("auth must be an object")
  else if (!["none", "key", "account"].includes(String(input.auth.mode)))
    errors.push("auth.mode must be none, key or account")

  if (!isObj(input.capabilities)) errors.push("capabilities must be an object")
  else {
    for (const key of ["ws", "batch", "settings", "declarativeOnly"]) {
      if (!isBool(input.capabilities[key])) errors.push(`capabilities.${key} must be a boolean`)
    }
  }

  if (!isObj(input.limits)) errors.push("limits must be an object")
  else {
    if (!isPosNum(input.limits.maxConcurrentRequests))
      errors.push("limits.maxConcurrentRequests must be > 0")
    if (!isPosNum(input.limits.maxTelemetryHz)) errors.push("limits.maxTelemetryHz must be > 0")
  }

  return result(errors, errors.length ? undefined : (input as unknown as RobotInfo))
}

export function assertValidInfo(input: unknown): RobotInfo {
  const res = validateInfo(input)
  if (!res.valid) throw new ProtocolValidationError("info", res.errors)
  return res.value!
}

export function validateAssetEntry(input: unknown, path = "assets[]"): ValidationResult<AssetEntry> {
  const errors: string[] = []
  if (!isObj(input)) return result([`${path} must be an object`])
  if (!isAssetPath(input.path)) errors.push(`${path}.path must be a /panels/v1/assets/... path without traversal`)
  if (input.sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(String(input.sha256)))
    errors.push(`${path}.sha256 must be a 64-character hex digest`)
  if (input.etag !== undefined && typeof input.etag !== "string") errors.push(`${path}.etag must be a string`)
  if (!["bundle", "style", "icon", "static"].includes(String(input.kind)))
    errors.push(`${path}.kind must be bundle, style, icon or static`)
  if (input.size !== undefined && !isNum(input.size)) errors.push(`${path}.size must be a number`)
  return result(errors, errors.length ? undefined : (input as unknown as AssetEntry))
}

export function validateWidgetManifest(input: unknown, idx = 0): ValidationResult<WidgetManifest> {
  const errors: string[] = []
  const path = `widgets[${idx}]`
  if (!isObj(input)) return result([`${path} must be an object`])
  if (!isStr(input.id)) errors.push(`${path}.id must be a non-empty string`)
  if (!isStr(input.name)) errors.push(`${path}.name must be a non-empty string`)
  const hasCustom = isStr(input.entry) || isStr(input.mountName)
  const hasBuiltin = isStr(input.builtin)
  if (!hasCustom && !hasBuiltin)
    errors.push(`${path} must declare either entry/mountName or builtin`)
  if (isStr(input.entry) && !isAssetPath(input.entry))
    errors.push(`${path}.entry must point under /panels/v1/assets/ without traversal`)
  if (isStr(input.mountName) && !isStr(input.entry))
    errors.push(`${path}.mountName requires entry`)
  if (input.builtin !== undefined && !isStr(input.builtin)) errors.push(`${path}.builtin must be a string`)
  if (input.config !== undefined) {
    const cfg = validateDeclarativeConfig(input.config)
    if (!cfg.valid) errors.push(...cfg.errors.map((e) => `${path}.${e}`))
  }
  for (const dim of ["minW", "minH", "maxW", "maxH"] as const) {
    if (input[dim] !== undefined && (!isInt(input[dim]) || (input[dim] as number) < 1))
      errors.push(`${path}.${dim} must be a positive integer`)
  }
  if (input.topics !== undefined) {
    if (!Array.isArray(input.topics) || input.topics.some((t) => typeof t !== "string"))
      errors.push(`${path}.topics must be an array of strings`)
  }
  return result(errors, errors.length ? undefined : (input as unknown as WidgetManifest))
}

export function validateNavletManifest(input: unknown, idx = 0): ValidationResult<NavletManifest> {
  const errors: string[] = []
  const path = `navlets[${idx}]`
  if (!isObj(input)) return result([`${path} must be an object`])
  if (!isStr(input.id)) errors.push(`${path}.id must be a non-empty string`)
  if (!isStr(input.name)) errors.push(`${path}.name must be a non-empty string`)
  const hasCustom = isStr(input.entry) || isStr(input.mountName)
  const hasBuiltin = isStr(input.builtin)
  if (!hasCustom && !hasBuiltin)
    errors.push(`${path} must declare either entry/mountName or builtin`)
  if (isStr(input.entry) && !isAssetPath(input.entry))
    errors.push(`${path}.entry must point under /panels/v1/assets/ without traversal`)
  if (input.config !== undefined) {
    const cfg = validateDeclarativeConfig(input.config)
    if (!cfg.valid) errors.push(...cfg.errors.map((e) => `${path}.${e}`))
  }
  return result(errors, errors.length ? undefined : (input as unknown as NavletManifest))
}

export function validateTemplate(input: unknown, idx = 0): ValidationResult<TemplateDef> {
  const errors: string[] = []
  const path = `templates[${idx}]`
  if (!isObj(input)) return result([`${path} must be an object`])
  if (!isStr(input.name)) errors.push(`${path}.name must be a non-empty string`)
  if (!Array.isArray(input.widgets)) errors.push(`${path}.widgets must be an array`)
  else {
    input.widgets.forEach((group, gi) => {
      if (!isObj(group)) {
        errors.push(`${path}.widgets[${gi}] must be an object`)
        return
      }
      for (const key of ["x", "y", "w", "h"]) {
        if (!isInt(group[key]) || (group[key] as number) < 0)
          errors.push(`${path}.widgets[${gi}].${key} must be a non-negative integer`)
      }
      if ((group.w as number) < 1 || (group.h as number) < 1)
        errors.push(`${path}.widgets[${gi}] size must be >= 1`)
      if (!Array.isArray(group.widgets))
        errors.push(`${path}.widgets[${gi}].widgets must be an array`)
      else if (group.widgets.some((w) => !isObj(w) || typeof w.widgetID !== "string"))
        errors.push(`${path}.widgets[${gi}].widgets entries need widgetID`)
    })
  }
  if (!Array.isArray(input.navlets)) errors.push(`${path}.navlets must be an array`)
  else if (input.navlets.some((n) => !isObj(n) || typeof n.navletID !== "string"))
    errors.push(`${path}.navlets entries need navletID`)
  return result(errors, errors.length ? undefined : (input as unknown as TemplateDef))
}

export function validateSettingsField(input: unknown, path = "field"): ValidationResult<SettingsField> {
  const errors: string[] = []
  if (!isObj(input)) return result([`${path} must be an object`])
  if (!isStr(input.key)) errors.push(`${path}.key must be a non-empty string`)
  if (!isStr(input.label)) errors.push(`${path}.label must be a non-empty string`)
  const types = ["boolean", "number", "range", "string", "select", "action"]
  if (!types.includes(String(input.type))) errors.push(`${path}.type must be one of ${types.join(", ")}`)
  if (input.type === "range") {
    if (!isNum(input.min) || !isNum(input.max) || input.min >= input.max)
      errors.push(`${path} range requires min < max`)
  }
  if (input.type === "select") {
    if (!Array.isArray(input.options) || input.options.length === 0)
      errors.push(`${path} select requires non-empty options`)
    else if (input.options.some((o) => !isObj(o) || typeof o.label !== "string" || o.value === undefined))
      errors.push(`${path}.options need label and value`)
  }
  if (input.type === "action" && input.default !== undefined)
    errors.push(`${path} action fields cannot have a default`)
  return result(errors, errors.length ? undefined : (input as unknown as SettingsField))
}

export function validateSettingsSchema(input: unknown): ValidationResult<SettingsSchema> {
  const errors: string[] = []
  if (!isObj(input)) return result(["settingsSchema must be an object"])
  if (!Array.isArray(input.sections)) return result(["settingsSchema.sections must be an array"])
  const seen = new Set<string>()
  input.sections.forEach((section, si) => {
    if (!isObj(section)) {
      errors.push(`sections[${si}] must be an object`)
      return
    }
    if (!isStr(section.id)) errors.push(`sections[${si}].id must be a non-empty string`)
    if (!isStr(section.title)) errors.push(`sections[${si}].title must be a non-empty string`)
    if (!Array.isArray(section.fields)) {
      errors.push(`sections[${si}].fields must be an array`)
      return
    }
    section.fields.forEach((field, fi) => {
      const res = validateSettingsField(field, `sections[${si}].fields[${fi}]`)
      errors.push(...res.errors)
      if (isObj(field) && isStr(field.key)) {
        if (seen.has(field.key)) errors.push(`duplicate settings key: ${field.key}`)
        seen.add(field.key)
      }
    })
  })
  return result(errors, errors.length ? undefined : (input as unknown as SettingsSchema))
}

function isJsonValue(value: unknown, depth = 0): boolean {
  if (value === null) return true
  const t = typeof value
  if (t === "string" || t === "boolean") return true
  if (t === "number") return Number.isFinite(value as number)
  if (depth >= 6) return false
  if (Array.isArray(value)) return value.every((v) => isJsonValue(v, depth + 1))
  if (isObj(value)) return Object.values(value).every((v) => isJsonValue(v, depth + 1))
  return false
}

export function validateDeclarativeConfig(input: unknown): ValidationResult<Record<string, unknown>> {
  const errors: string[] = []
  if (!isObj(input)) return result(["declarative config must be an object"])
  for (const [key, value] of Object.entries(input)) {
    if (!isJsonValue(value)) errors.push(`config.${key} has an unsupported value type`)
  }
  return result(errors, errors.length ? undefined : (input as Record<string, unknown>))
}

export function validateBatchRequest(input: unknown): ValidationResult<BatchRequest> {
  const errors: string[] = []
  if (!isObj(input)) return result(["batch request must be an object"])
  if (!isStr(input.path) || !input.path.startsWith("/")) errors.push("batch request path must start with /")
  if (input.method !== undefined && !["GET", "POST", "PATCH", "PUT", "DELETE"].includes(String(input.method)))
    errors.push("batch request method is not supported")
  return result(errors, errors.length ? undefined : (input as unknown as BatchRequest))
}

export function validateBatchResponse(input: unknown): ValidationResult<BatchResponse> {
  const errors: string[] = []
  if (!isObj(input)) return result(["batch response must be an object"])
  if (!isInt(input.status) || input.status < 100 || input.status > 599)
    errors.push("batch response status must be a valid HTTP status")
  if (input.error !== undefined && typeof input.error !== "string")
    errors.push("batch response error must be a string")
  return result(errors, errors.length ? undefined : (input as unknown as BatchResponse))
}

export function validateWsFrame(input: unknown): ValidationResult<WsFrame> {
  const errors: string[] = []
  if (!isObj(input)) return result(["frame must be an object"])
  if (!isStr(input.type)) return result(["frame.type must be a non-empty string"])
  switch (input.type) {
    case "subscribe":
    case "unsubscribe":
      if (!isStr(input.topic)) errors.push(`${input.type} requires topic`)
      break
    case "publish":
      if (!isStr(input.topic)) errors.push("publish requires topic")
      break
    case "client.context":
      if (input.context === undefined) {
        errors.push("client.context requires context")
      } else if (!isObj(input.context)) {
        errors.push("client.context.context must be an object")
      } else {
        const c = input.context as Partial<ClientContext>
        if (!["full", "balanced", "low-bandwidth", "minimal"].includes(String(c.latencyMode)))
          errors.push("client.context.latencyMode is invalid")
        if (
          !Array.isArray(c.visibleWidgets) ||
          c.visibleWidgets.some((v) => typeof v !== "string")
        )
          errors.push("client.context.visibleWidgets must be an array of strings")
        if (!Array.isArray(c.activeTopics) || c.activeTopics.some((v) => typeof v !== "string"))
          errors.push("client.context.activeTopics must be an array of strings")
      }
      break
    case "event":
      if (!isStr(input.topic)) errors.push("event requires topic")
      break
    case "subscribed":
    case "unsubscribed":
      if (!isStr(input.topic)) errors.push(`${input.type} requires topic`)
      break
    case "assets.changed":
      if (!isStr(input.assetsVersion)) errors.push("assets.changed requires assetsVersion")
      break
    case "settings.changed":
      if (!isObj(input.settings)) errors.push("settings.changed requires settings object")
      break
    case "notification":
      if (!isStr(input.message)) errors.push("notification requires message")
      if (input.level !== undefined && !["info", "warning", "error"].includes(String(input.level)))
        errors.push("notification level is invalid")
      break
    case "error":
      if (!isStr(input.message)) errors.push("error requires message")
      break
    case "auth":
      break
    default:
      errors.push(`unknown frame type: ${input.type}`)
  }
  return result(errors, errors.length ? undefined : (input as unknown as WsFrame))
}

export function validateManifest(input: unknown): ValidationResult<RobotManifest> {
  const errors: string[] = []
  if (!isObj(input)) return result(["manifest must be an object"])
  if (!isStr(input.assetsVersion)) errors.push("assetsVersion must be a non-empty string")
  if (input.assetsBaseUrl !== undefined) {
    if (!isStr(input.assetsBaseUrl)) errors.push("assetsBaseUrl must be a string")
    else {
      try {
        const base = new URL(input.assetsBaseUrl)
        if (!["http:", "https:"].includes(base.protocol))
          errors.push("assetsBaseUrl must use http or https")
      } catch {
        errors.push("assetsBaseUrl must be a valid URL")
      }
    }
  }
  const assetPaths = new Set<string>()
  if (!Array.isArray(input.assets)) errors.push("assets must be an array")
  else {
    input.assets.forEach((a, i) => {
      const res = validateAssetEntry(a, `assets[${i}]`)
      errors.push(...res.errors)
      if (isObj(a) && isStr(a.path)) {
        if (assetPaths.has(a.path)) errors.push(`duplicate asset path: ${a.path}`)
        assetPaths.add(a.path)
      }
    })
  }

  if (!Array.isArray(input.widgets)) errors.push("widgets must be an array")
  else {
    const ids = new Set<string>()
    input.widgets.forEach((w, i) => {
      errors.push(...validateWidgetManifest(w, i).errors)
      if (isObj(w) && isStr(w.id)) {
        if (ids.has(w.id)) errors.push(`duplicate widget id: ${w.id}`)
        ids.add(w.id)
        if (isStr(w.entry) && !assetPaths.has(w.entry))
          errors.push(`widgets[${i}].entry is not listed in assets[]: ${w.entry}`)
      }
    })
  }

  if (!Array.isArray(input.navlets)) errors.push("navlets must be an array")
  else {
    const ids = new Set<string>()
    input.navlets.forEach((n, i) => {
      errors.push(...validateNavletManifest(n, i).errors)
      if (isObj(n) && isStr(n.id)) {
        if (ids.has(n.id)) errors.push(`duplicate navlet id: ${n.id}`)
        ids.add(n.id)
        if (isStr(n.entry) && !assetPaths.has(n.entry))
          errors.push(`navlets[${i}].entry is not listed in assets[]: ${n.entry}`)
      }
    })
  }

  if (!Array.isArray(input.templates)) errors.push("templates must be an array")
  else input.templates.forEach((t, i) => errors.push(...validateTemplate(t, i).errors))

  if (input.settingsSchema !== undefined) {
    errors.push(...validateSettingsSchema(input.settingsSchema).errors)
  }

  return result(errors, errors.length ? undefined : (input as unknown as RobotManifest))
}

export function assertValidManifest(input: unknown): RobotManifest {
  const res = validateManifest(input)
  if (!res.valid) throw new ProtocolValidationError("manifest", res.errors)
  return res.value!
}

export function assertValidSettingsSchema(input: unknown): SettingsSchema {
  const res = validateSettingsSchema(input)
  if (!res.valid) throw new ProtocolValidationError("settingsSchema", res.errors)
  return res.value!
}

export function assertValidWsFrame(input: unknown): WsFrame {
  const res = validateWsFrame(input)
  if (!res.valid) throw new ProtocolValidationError("ws frame", res.errors)
  return res.value!
}

export function isCompatibleProtocol(info: Pick<RobotInfo, "protocolVersion">): boolean {
  return info.protocolVersion === PANELS_API_VERSION
}

export { PANELS_API_VERSION }
