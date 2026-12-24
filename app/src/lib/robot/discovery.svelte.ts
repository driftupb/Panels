import type { RobotCapabilities } from "@panels/sdk"
import { invokeTauri, isTauriRuntime } from "$lib/backend"

export interface DiscoveredRobot {
  id: string
  name: string
  address: string
  transport: string
  assetsVersion?: string
  authMode?: string
  icon?: string
  description?: string
  capabilities?: RobotCapabilities
  limits?: { maxConcurrentRequests: number; maxTelemetryHz: number }
  online: boolean
  lastSeen?: number
  source?: string
}

const REFRESH_MS = 450

class DiscoveryStore {
  discovered = $state<DiscoveredRobot[]>([])
  lastError = $state<string | null>(null)
  private timer: ReturnType<typeof setInterval> | null = null
  private polling = false
  private unlisten: (() => void) | null = null

  start() {
    if (this.timer !== null) return
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS)
    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen("discovery-updated", () => {
            void this.refresh()
          }),
        )
        .then((unlisten) => {
          this.unlisten = unlisten
        })
        .catch(() => {})
    }
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    this.unlisten?.()
    this.unlisten = null
  }

  async refresh() {
    if (this.polling) return
    this.polling = true
    try {
      if (isTauriRuntime()) {
        const list = await invokeTauri<DiscoveredRobot[]>("discovery_list")
        if (Array.isArray(list)) {
          this.discovered = list
          this.lastError = null
        }
        return
      }
      if (typeof fetch === "undefined") return
      const response = await fetch("/api/discover", { cache: "no-store" })
      if (!response.ok) return
      const data = (await response.json()) as { robots?: DiscoveredRobot[] }
      this.discovered = Array.isArray(data.robots) ? data.robots : []
      this.lastError = null
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
    } finally {
      this.polling = false
    }
  }

  /** Test helper. */
  inject(robot: DiscoveredRobot) {
    const idx = this.discovered.findIndex((r) => r.id === robot.id)
    if (idx === -1) this.discovered.push(robot)
    else this.discovered[idx] = robot
  }
}

export const discovery = new DiscoveryStore()
