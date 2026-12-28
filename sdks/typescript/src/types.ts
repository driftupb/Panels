export const PANELS_API_VERSION = 1 as const

export type AuthMode = "none" | "key" | "account"
export type LatencyMode = "full" | "balanced" | "low-bandwidth" | "minimal"
export type AssetKind = "bundle" | "style" | "icon" | "static"
export type ComponentKind = "widget" | "navlet"

export interface RobotCapabilities {
  ws: boolean
  batch: boolean
  settings: boolean
  declarativeOnly: boolean
  [key: string]: boolean | undefined
}

export interface RobotLimits {
  maxConcurrentRequests: number
  maxTelemetryHz: number
}

export interface RobotInfo {
  id: string
  name: string
  edition: string
  icon?: string
  description?: string
  transport: string
  protocolVersion: number
  assetsVersion: string
  auth: { mode: AuthMode; realm?: string }
  capabilities: RobotCapabilities
  limits: RobotLimits
}

export interface AssetEntry {
  path: string
  sha256?: string
  etag?: string
  kind: AssetKind
  size?: number
}

export interface DeclarativeWidgetConfig {
  title?: string
  metric?: string
  unit?: string
  topic?: string
  topics?: string[]
  [key: string]: unknown
}

export interface WidgetManifest {
  id: string
  name: string
  entry?: string
  mountName?: string
  builtin?: string
  config?: DeclarativeWidgetConfig
  minW?: number
  minH?: number
  maxW?: number
  maxH?: number
  topics?: string[]
}

export interface NavletManifest {
  id: string
  name: string
  entry?: string
  mountName?: string
  builtin?: string
  config?: DeclarativeWidgetConfig
  topics?: string[]
}

export interface TemplateWidget {
  widgetID: string
}

export interface TemplateWidgetGroup {
  x: number
  y: number
  w: number
  h: number
  widgets: TemplateWidget[]
}

export interface TemplateNavlet {
  navletID: string
}

export interface TemplateDef {
  name: string
  widgets: TemplateWidgetGroup[]
  navlets: TemplateNavlet[]
}

export type SettingsFieldType =
  | "boolean"
  | "number"
  | "range"
  | "string"
  | "select"
  | "action"

export interface SettingsField {
  key: string
  label: string
  type: SettingsFieldType
  description?: string
  default?: unknown
  min?: number
  max?: number
  step?: number
  options?: { label: string; value: string | number }[]
  placeholder?: string
}

export interface SettingsSection {
  id: string
  title: string
  description?: string
  fields: SettingsField[]
}

export interface SettingsSchema {
  sections: SettingsSection[]
}

export type SettingValue = string | number | boolean | null

export interface RobotManifest {
  assetsVersion: string
  assetsBaseUrl?: string
  assets: AssetEntry[]
  widgets: WidgetManifest[]
  navlets: NavletManifest[]
  templates: TemplateDef[]
  settingsSchema?: SettingsSchema
}

export interface ClientContext {
  latencyMode: LatencyMode
  overrides?: {
    maxTelemetryHz?: number
    streamQuality?: "low" | "medium" | "high"
  }
  visibleWidgets: string[]
  activeTopics: string[]
}

export interface BatchRequest {
  id?: string
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"
  path: string
  body?: unknown
}

export interface BatchResponse {
  id?: string
  status: number
  body?: unknown
  error?: string
}

export type ClientWsFrame =
  | { type: "subscribe"; topic: string }
  | { type: "unsubscribe"; topic: string }
  | { type: "publish"; topic: string; payload?: unknown }
  | { type: "client.context"; context: ClientContext }
  | { type: "auth"; token?: string; key?: string }

export type ServerWsFrame =
  | { type: "event"; topic: string; payload?: unknown; ts?: number }
  | { type: "subscribed"; topic: string }
  | { type: "unsubscribed"; topic: string }
  | { type: "assets.changed"; assetsVersion: string }
  | { type: "settings.changed"; settings: Record<string, SettingValue> }
  | { type: "notification"; message: string; level?: "info" | "warning" | "error" }
  | { type: "client.context"; context?: ClientContext }
  | { type: "error"; message: string }

export type WsFrame = ClientWsFrame | ServerWsFrame

export interface AuthCredentials {
  key?: string
  token?: string
  username?: string
  password?: string
}

export interface RobotProbeResult {
  transport: string
  baseUrl: string
  info: RobotInfo
  latencyMs?: number
}

export interface SavedRobotProfile {
  id: string
  name: string
  icon?: string
  lastAddress: string
  transport: string
  authMode: AuthMode
  credentials?: AuthCredentials
  description?: string
  lastConnectedAt?: number
  cached?: boolean
}

export interface SubscriptionHandle {
  unsubscribe(): void
}

export interface WidgetTransport {
  request<T = unknown>(path: string, init?: RequestInit): Promise<T>
  fetchBatched<T = unknown>(req: Omit<BatchRequest, "id">): Promise<T>
  subscribe(topic: string, handler: (payload: unknown) => void): () => void
  publish(topic: string, payload?: unknown): Promise<void>
  fetchAsset?(path: string, init?: RequestInit): Promise<Response>
}

export interface WidgetSettings {
  get<T = SettingValue>(key: string): T | undefined
  set(key: string, value: SettingValue): Promise<void>
  all(): Record<string, SettingValue>
  subscribe?(handler: (values: Record<string, SettingValue>) => void): () => void
  readonly schema?: SettingsSchema
}

export interface WidgetGlobalSettings {
  readonly theme: string
  readonly latencyMode: LatencyMode
  readonly maxTelemetryHz?: number
  readonly streamQuality?: "low" | "medium" | "high"
  setTheme?(id: string): void
  setLatencyMode?(mode: LatencyMode): void
}

export interface InputSnapshot {
  connected: boolean
  source: string
  id: string
  buttons: Record<string, boolean>
  axes: {
    leftX: number
    leftY: number
    rightX: number
    rightY: number
    l2: number
    r2: number
  }
  timestamp: number
}

export interface WidgetInput {
  readonly state: InputSnapshot
  subscribe(handler: (snapshot: InputSnapshot) => void): () => void
  latest(): InputSnapshot
}

export interface WidgetNotifications {
  push(message: string, level?: "info" | "warning" | "error"): void
}

export interface PanelsWidgetContext {
  apiVersion: typeof PANELS_API_VERSION
  robotId: string
  widgetId: string
  transport: WidgetTransport
  settings: WidgetSettings
  globalSettings: WidgetGlobalSettings
  input: WidgetInput
  notifications: WidgetNotifications
  readonly visibility: boolean
  onVisibilityChange?(handler: (visible: boolean) => void): () => void
}

export interface WidgetMountResult {
  destroy(): void
}

export type WidgetMount = (
  target: HTMLElement,
  context: PanelsWidgetContext,
) => WidgetMountResult | void | Promise<WidgetMountResult | void>

export interface WidgetModule {
  panelsApiVersion?: number
  mounts?: Record<string, WidgetMount>
  mount?: WidgetMount
  default?: WidgetMount
  [key: string]: unknown
}

export interface TransportAdapter {
  readonly id: string
  probe(address: string): Promise<RobotProbeResult | null>
  connect(profile: SavedRobotProfile, credentials: AuthCredentials): Promise<RobotInfo>
  disconnect(): Promise<void>
  request<T = unknown>(path: string, init?: RequestInit): Promise<T>
  fetchBatched<T = unknown>(req: Omit<BatchRequest, "id">): Promise<T>
  subscribe(topic: string, handler: (payload: unknown) => void): () => void
  publish(topic: string, payload?: unknown): Promise<void>
  fetchAsset(path: string, init?: RequestInit): Promise<Response>
  syncClientContext(ctx: ClientContext): void
  login?(username: string, password: string): Promise<{ token: string; expiresAt?: number }>
  onEvent?(handler: (event: TransportEvent) => void): () => void
}

export type TransportEvent =
  | { type: "assets.changed"; assetsVersion: string }
  | { type: "settings.changed"; settings: Record<string, SettingValue> }
  | { type: "notification"; message: string; level?: "info" | "warning" | "error" }
  | { type: "connection"; state: "connected" | "disconnected" | "reconnecting" }
  | { type: "auth.required"; kind: "key" | "account" }
