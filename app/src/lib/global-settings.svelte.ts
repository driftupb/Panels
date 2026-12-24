import type { ClientContext, LatencyMode } from "@panels/sdk"
import { theme, type ThemeId } from "./theme.svelte"

export const LATENCY_MODES: {
  id: LatencyMode
  name: string
  note: string
}[] = [
  { id: "full", name: "Full", note: "High-rate live streaming" },
  { id: "balanced", name: "Balanced", note: "Moderate telemetry rate" },
  { id: "low-bandwidth", name: "Low bandwidth", note: "Throttled polling / streaming" },
  { id: "minimal", name: "Minimal", note: "Slowest updates, smallest traffic" },
]

const KEY = "panels-global-settings"

export interface PersistedGlobalSettings {
  latencyMode: LatencyMode
  maxTelemetryHz?: number
  streamQuality?: "low" | "medium" | "high"
}

function isLatencyMode(v: unknown): v is LatencyMode {
  return ["full", "balanced", "low-bandwidth", "minimal"].includes(String(v))
}

function readStored(): PersistedGlobalSettings {
  const fallback: PersistedGlobalSettings = { latencyMode: "full" }
  try {
    if (typeof localStorage === "undefined") return fallback
    const raw = localStorage.getItem(KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw)
    return {
      latencyMode: isLatencyMode(parsed.latencyMode) ? parsed.latencyMode : "full",
      maxTelemetryHz:
        typeof parsed.maxTelemetryHz === "number" && parsed.maxTelemetryHz > 0
          ? parsed.maxTelemetryHz
          : undefined,
      streamQuality: ["low", "medium", "high"].includes(parsed.streamQuality)
        ? parsed.streamQuality
        : undefined,
    }
  } catch {
    return fallback
  }
}

class GlobalSettingsStore {
  latencyMode = $state<LatencyMode>("full")
  maxTelemetryHz = $state<number | undefined>(undefined)
  streamQuality = $state<"low" | "medium" | "high" | undefined>(undefined)
  private listeners = new Set<(settings: PersistedGlobalSettings) => void>()

  constructor() {
    const stored = readStored()
    this.latencyMode = stored.latencyMode
    this.maxTelemetryHz = stored.maxTelemetryHz
    this.streamQuality = stored.streamQuality
  }

  get theme(): string {
    return theme.current
  }

  get overrides() {
    if (this.maxTelemetryHz === undefined && this.streamQuality === undefined) return undefined
    return {
      ...(this.maxTelemetryHz !== undefined ? { maxTelemetryHz: this.maxTelemetryHz } : {}),
      ...(this.streamQuality !== undefined ? { streamQuality: this.streamQuality } : {}),
    }
  }

  setLatencyMode(mode: LatencyMode) {
    if (!isLatencyMode(mode)) return
    this.latencyMode = mode
    this.persistAndNotify()
  }

  setMaxTelemetryHz(hz: number | undefined) {
    this.maxTelemetryHz = hz && hz > 0 ? hz : undefined
    this.persistAndNotify()
  }

  setStreamQuality(quality: "low" | "medium" | "high" | undefined) {
    this.streamQuality = quality
    this.persistAndNotify()
  }

  setTheme(id: ThemeId) {
    theme.apply(id)
    // Theme is stored by theme.svelte.ts; widgets read it reactively.
    this.notify()
  }

  subscribe(listener: (settings: PersistedGlobalSettings) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private persistAndNotify() {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(
          KEY,
          JSON.stringify({
            latencyMode: this.latencyMode,
            maxTelemetryHz: this.maxTelemetryHz,
            streamQuality: this.streamQuality,
          }),
        )
      }
    } catch {
      // storage can be blocked; current session still applies
    }
    this.notify()
  }

  private notify() {
    const current = this.snapshot()
    for (const listener of this.listeners) listener(current)
  }

  snapshot(): PersistedGlobalSettings {
    return {
      latencyMode: this.latencyMode,
      maxTelemetryHz: this.maxTelemetryHz,
      streamQuality: this.streamQuality,
    }
  }

  contextPart(): Pick<ClientContext, "latencyMode" | "overrides"> {
    return {
      latencyMode: this.latencyMode,
      ...(this.overrides ? { overrides: this.overrides } : {}),
    }
  }

  /** Test helper. */
  reset() {
    this.latencyMode = "full"
    this.maxTelemetryHz = undefined
    this.streamQuality = undefined
    this.persistAndNotify()
  }
}

export const globalSettings = new GlobalSettingsStore()
