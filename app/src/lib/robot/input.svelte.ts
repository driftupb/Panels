import type { InputSnapshot } from "@panels/sdk"
import { invokeTauri, isTauriRuntime } from "$lib/backend"
import {
  NEUTRAL_INPUT,
  normalizeGamepad,
  normalizeSwitch,
  snapshotsEqual,
  type SwitchSnapshotLike,
} from "./input"

const POLL_MS = 16
const SWITCH_FRESH_MS = 750

/**
 * Unified Gamepad + Nintendo Switch input manager.
 *
 * Browser Gamepads are polled each frame; native Switch input is fed through
 * `setSwitchSnapshot()` (or a `panels-switch-input` window event from the
 * Tauri switch-input plugin bridge).
 */
export class UnifiedInput {
  state = $state<InputSnapshot>({ ...NEUTRAL_INPUT })
  private timer: ReturnType<typeof setInterval> | null = null
  private subscribers = new Set<(snapshot: InputSnapshot) => void>()
  private switchSnapshot: SwitchSnapshotLike | null = null
  private switchDeviceName: string | undefined
  private switchReceivedAt = 0
  private listener: ((event: Event) => void) | null = null
  private nativeTimer: ReturnType<typeof setInterval> | null = null
  private nativePolling = false

  start() {
    if (this.timer !== null) return
    if (typeof window !== "undefined") {
      this.listener = (event: Event) => {
        const detail = (event as CustomEvent).detail as
          | { snapshot?: SwitchSnapshotLike; deviceName?: string }
          | SwitchSnapshotLike
          | undefined
        if (!detail) return
        if ("snapshot" in detail && detail.snapshot) {
          this.setSwitchSnapshot(detail.snapshot, detail.deviceName)
        } else {
          this.setSwitchSnapshot(detail as SwitchSnapshotLike)
        }
      }
      window.addEventListener("panels-switch-input", this.listener)
    }
    this.pollNow()
    this.timer = setInterval(() => this.pollNow(), POLL_MS)
    void this.startNativeSwitchBridge()
  }

  /** Bridge the optional Tauri switch-input plugin (Android Switch build) into the unified API. */
  private async startNativeSwitchBridge() {
    if (!isTauriRuntime() || this.nativeTimer !== null) return
    try {
      await invokeTauri("plugin:switch-input|configure", {
        payload: {
          streams: {
            buttons: { mode: "poll", rateMs: 16 },
            axes: { mode: "poll", rateMs: 16, deadzone: 0.12 },
          },
        },
      })
    } catch {
      // Plugin not built into this target (desktop / standard Android); use Web Gamepad API.
      return
    }
    this.nativeTimer = setInterval(async () => {
      if (this.nativePolling) return
      this.nativePolling = true
      try {
        const snapshot = await invokeTauri<any>("plugin:switch-input|poll", {
          payload: { streams: ["buttons", "axes"] },
        })
        if (snapshot && (snapshot.buttons || snapshot.axes)) {
          this.setSwitchSnapshot(
            {
              buttons: snapshot.buttons,
              axes: snapshot.axes,
              timestamp: snapshot.timestamp,
            },
            "Nintendo Switch Controller",
          )
        }
      } catch {
        // Device/plugin went away: stop polling and let Gamepad polling continue.
        if (this.nativeTimer !== null) clearInterval(this.nativeTimer)
        this.nativeTimer = null
      } finally {
        this.nativePolling = false
      }
    }, 32)
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    if (this.nativeTimer !== null) clearInterval(this.nativeTimer)
    this.nativeTimer = null
    if (this.listener && typeof window !== "undefined") {
      window.removeEventListener("panels-switch-input", this.listener)
    }
    this.listener = null
  }

  setSwitchSnapshot(snapshot: SwitchSnapshotLike, deviceName?: string) {
    this.switchSnapshot = snapshot
    this.switchDeviceName = deviceName
    this.switchReceivedAt = Date.now()
    const normalized = normalizeSwitch(snapshot, deviceName)
    this.publish(normalized)
  }

  clearSwitch() {
    this.switchSnapshot = null
    this.switchDeviceName = undefined
    this.switchReceivedAt = 0
  }

  pollNow() {
    const now = Date.now()
    if (this.switchSnapshot && now - this.switchReceivedAt <= SWITCH_FRESH_MS) {
      this.publish(normalizeSwitch(this.switchSnapshot, this.switchDeviceName, now))
      return
    }
    let pad: GamepadLike | undefined
    try {
      const pads = typeof navigator !== "undefined" ? navigator.getGamepads?.() ?? [] : []
      pad = Array.from(pads).find((p) => p?.connected) as GamepadLike | undefined
    } catch {
      pad = undefined
    }
    this.publish(normalizeGamepad(pad, now))
  }

  private publish(snapshot: InputSnapshot) {
    if (snapshotsEqual(this.state, snapshot)) return
    this.state = snapshot
    for (const handler of this.subscribers) {
      try {
        handler(snapshot)
      } catch {
        // subscriber errors must not break the poll loop
      }
    }
  }

  latest(): InputSnapshot {
    return this.state
  }

  subscribe(handler: (snapshot: InputSnapshot) => void) {
    this.subscribers.add(handler)
    return () => this.subscribers.delete(handler)
  }

  /** Test helper: feed an arbitrary snapshot. */
  forceSnapshot(snapshot: InputSnapshot) {
    this.publish(snapshot)
  }
}

type GamepadLike = import("./input").GamepadLike

export const unifiedInput = new UnifiedInput()
