import { PANELS_API_VERSION, type PanelsWidgetContext, type WidgetInput, type WidgetTransport } from "@panels/sdk"
import { globalSettings } from "$lib/global-settings.svelte"
import { global } from "$lib/state.svelte"
import { theme } from "$lib/theme.svelte"
import { robotSettings } from "./settings.svelte"
import { unifiedInput } from "./input.svelte"
import { robotManager } from "./manager.svelte"
import { VisibilityTopicGate } from "./visibility"

/**
 * Per-mounted-widget runtime. Visibility gates transport subscriptions so
 * off-workspace/hidden widgets stop receiving telemetry and are removed from
 * the robot's active topic list.
 */
export class WidgetRuntime {
  visibleState = $state<{ value: boolean }>({ value: true })
  private gate: VisibilityTopicGate
  private visibilityUnsub: (() => void) | null = null
  private disposed = false
  readonly robotId: string
  readonly widgetId: string
  readonly instanceKey: string

  constructor(robotId: string, widgetId: string, initialVisible = true) {
    this.robotId = robotId
    this.widgetId = widgetId
    this.instanceKey = `${widgetId}#${Math.random().toString(36).slice(2)}`
    this.visibleState.value = initialVisible
    this.gate = new VisibilityTopicGate(
      () => robotManager.getTransport(),
      () => robotManager.offline,
    )
    if (!initialVisible) this.gate.setVisible(false)
  }

  get visible() {
    return this.visibleState.value
  }

  setVisibility(visible: boolean) {
    if (this.disposed || this.visibleState.value === visible) return
    this.visibleState.value = visible
    this.gate.setVisible(visible)
    if (visible) robotManager.setWidgetVisibility(this.instanceKey, this.widgetId, true)
    else robotManager.removeWidgetVisibility(this.instanceKey)
  }

  subscribe(topic: string, handler: (payload: unknown) => void): () => void {
    if (this.disposed) return () => {}
    return this.gate.subscribe(topic, handler)
  }

  onVisibilityChange(handler: (visible: boolean) => void) {
    return this.gate.onVisibilityChange(handler)
  }

  /** Called after reconnect so subscriptions resume. */
  refresh() {
    this.gate.refresh()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.gate.dispose()
    this.visibilityUnsub?.()
    this.visibilityUnsub = null
    robotManager.removeWidgetVisibility(this.instanceKey)
  }
}

export interface CreatedWidgetContext {
  context: PanelsWidgetContext
  runtime: WidgetRuntime
}

export function createWidgetContext(
  robotId: string,
  widgetId: string,
  initialVisible = true,
): CreatedWidgetContext {
  const runtime = new WidgetRuntime(robotId, widgetId, initialVisible)

  const transport: WidgetTransport = {
    request: (path, init) => {
      const t = robotManager.getTransport()
      if (!t || robotManager.offline) return Promise.reject(new Error("Robot is offline"))
      return t.request(path, init)
    },
    fetchBatched: (req) => {
      const t = robotManager.getTransport()
      if (!t || robotManager.offline) return Promise.reject(new Error("Robot is offline"))
      return t.fetchBatched(req)
    },
    subscribe: (topic, handler) => runtime.subscribe(topic, handler),
    publish: (topic, payload) => {
      const t = robotManager.getTransport()
      if (!t || robotManager.offline) return Promise.reject(new Error("Robot is offline"))
      return t.publish(topic, payload)
    },
    fetchAsset: (path, init) => {
      const t = robotManager.getTransport()
      if (!t || robotManager.offline) return Promise.reject(new Error("Robot is offline"))
      return t.fetchAsset(path, init)
    },
  }

  const settings = {
    get<T = string | number | boolean | null>(key: string): T | undefined {
      return robotSettings.get<T>(key)
    },
    set(key: string, value: string | number | boolean | null) {
      return robotSettings.set(key, value)
    },
    all() {
      return robotSettings.all()
    },
    subscribe(handler: (values: Record<string, string | number | boolean | null>) => void) {
      return robotSettings.subscribe(handler)
    },
    get schema() {
      return robotSettings.schema
    },
  }

  const globalView = {
    get theme() {
      return theme.current
    },
    get latencyMode() {
      return globalSettings.latencyMode
    },
    get maxTelemetryHz() {
      return globalSettings.maxTelemetryHz
    },
    get streamQuality() {
      return globalSettings.streamQuality
    },
  }

  const input: WidgetInput = {
    get state() {
      return unifiedInput.state
    },
    subscribe: (handler) => unifiedInput.subscribe(handler),
    latest: () => unifiedInput.latest(),
  }

  const context: PanelsWidgetContext = {
    apiVersion: PANELS_API_VERSION,
    robotId,
    widgetId,
    transport,
    settings,
    globalSettings: globalView,
    input,
    notifications: {
      push(message, level = "info") {
        global.notificationsManager.add(message, level)
      },
    },
    get visibility() {
      return runtime.visible
    },
    onVisibilityChange: (handler) => runtime.onVisibilityChange(handler),
  }

  // Hidden/off-workspace widgets never register transient subscriptions or appear in client.context.
  if (initialVisible) robotManager.setWidgetVisibility(runtime.instanceKey, widgetId, true)

  return { context, runtime }
}
