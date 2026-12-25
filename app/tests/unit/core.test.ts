import { describe, expect, it, vi } from "vitest"
import { VisibilityTopicGate } from "$lib/robot/visibility"
import { layoutKey, loadLayoutPresets, saveLayoutPresets, type LayoutStorageLike } from "$lib/grid/layout-storage"
import { defaultSettingsFromSchema } from "$lib/robot/settings-schema"

describe("VisibilityTopicGate", () => {
  function fakeTransport() {
    const active = new Map<string, Set<(payload: unknown) => void>>()
    const calls: string[] = []
    return {
      active,
      calls,
      subscribe(topic: string, handler: (payload: unknown) => void) {
        calls.push(`sub:${topic}`)
        let set = active.get(topic)
        if (!set) {
          set = new Set()
          active.set(topic, set)
        }
        set.add(handler)
        return () => {
          calls.push(`unsub:${topic}`)
          const current = active.get(topic)
          if (!current) return
          current.delete(handler)
          if (current.size === 0) active.delete(topic)
        }
      },
      emit(topic: string, payload: unknown) {
        for (const handler of active.get(topic) ?? []) handler(payload)
      },
      topics() {
        return [...active.keys()].sort()
      },
    }
  }

  it("pauses underlying subscriptions when hidden and resumes when visible", () => {
    const transport = fakeTransport()
    const gate = new VisibilityTopicGate(() => transport)
    const received: unknown[] = []
    gate.subscribe("telemetry", (v) => received.push(v))
    expect(transport.topics()).toEqual(["telemetry"])
    expect(gate.activeTopics()).toEqual(["telemetry"])

    transport.emit("telemetry", { n: 1 })
    expect(received).toEqual([{ n: 1 }])

    const visibility: boolean[] = []
    gate.onVisibilityChange((v) => visibility.push(v))
    gate.setVisible(false)
    expect(transport.topics()).toEqual([])
    expect(gate.activeTopics()).toEqual([])
    expect(gate.ownedTopics()).toEqual(["telemetry"])
    transport.emit("telemetry", { n: 2 })
    expect(received).toEqual([{ n: 1 }])

    gate.setVisible(true)
    expect(transport.topics()).toEqual(["telemetry"])
    transport.emit("telemetry", { n: 3 })
    expect(received).toEqual([{ n: 1 }, { n: 3 }])
    expect(visibility).toEqual([false, true])
  })

  it("fan-out shares one transport subscription and isolates handler errors", () => {
    const transport = fakeTransport()
    const gate = new VisibilityTopicGate(() => transport)
    const a: unknown[] = []
    const b: unknown[] = []
    const offA = gate.subscribe("telemetry", () => {
      throw new Error("widget bug")
    })
    const offB = gate.subscribe("telemetry", (v) => a.push(v))
    const offC = gate.subscribe("telemetry", (v) => b.push(v))
    expect(transport.calls.filter((c) => c === "sub:telemetry")).toHaveLength(1)

    transport.emit("telemetry", 7)
    expect(a).toEqual([7])
    expect(b).toEqual([7])

    offA()
    offB()
    expect(transport.topics()).toEqual(["telemetry"])
    transport.emit("telemetry", 8)
    expect(b).toEqual([7, 8])
    offC()
    expect(transport.topics()).toEqual([])
  })

  it("unsubscribes on dispose and stays offline-aware", () => {
    const transport = fakeTransport()
    let offline = true
    const gate = new VisibilityTopicGate(() => transport, () => offline)
    gate.subscribe("camera", () => {})
    expect(transport.topics()).toEqual([])
    offline = false
    gate.refresh()
    expect(transport.topics()).toEqual(["camera"])
    gate.setVisible(false)
    gate.setVisible(true)
    expect(transport.topics()).toEqual(["camera"])
    gate.dispose()
    expect(transport.topics()).toEqual([])
    gate.subscribe("after-dispose", () => {})
    expect(transport.topics()).toEqual([])
  })
})

describe("per-robot layout storage", () => {
  function memoryStorage(): LayoutStorageLike & { map: Map<string, string> } {
    const map = new Map<string, string>()
    return {
      map,
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v)
      },
    }
  }

  it("isolates layouts per robot id", () => {
    const storage = memoryStorage()
    expect(layoutKey("robot-a")).toBe("layout:robot-a")
    saveLayoutPresets(
      "robot-a",
      { selected: 0, data: [{ name: "A layout", widgets: [{ x: 1 }], navlets: [] }] },
      storage,
    )
    saveLayoutPresets(
      "robot-b",
      { selected: 1, data: [{ name: "B layout", widgets: [], navlets: [] }] },
      storage,
    )
    expect(storage.map.has("layout:robot-a")).toBe(true)
    expect(storage.map.has("layout:robot-b")).toBe(true)
    expect(loadLayoutPresets("robot-a", storage)?.data[0].name).toBe("A layout")
    expect(loadLayoutPresets("robot-b", storage)?.data[0].name).toBe("B layout")
    expect(loadLayoutPresets("robot-c", storage)).toBeNull()

    // Updating one robot never changes the other.
    saveLayoutPresets("robot-a", { selected: 0, data: [{ name: "A2", widgets: [], navlets: [] }] }, storage)
    expect(loadLayoutPresets("robot-a", storage)?.data[0].name).toBe("A2")
    expect(loadLayoutPresets("robot-b", storage)?.data[0].name).toBe("B layout")
  })

  it("recovers cleanly from corrupt or missing layout entries", () => {
    const storage = memoryStorage()
    storage.setItem(layoutKey("r"), "{not json")
    expect(loadLayoutPresets("r", storage)).toBeNull()
    storage.setItem(layoutKey("r"), JSON.stringify({ selected: 9, data: [{ name: "X", widgets: [], navlets: [] }] }))
    expect(loadLayoutPresets("r", storage)?.selected).toBe(0)
  })
})

describe("schema-driven robot settings defaults", () => {
  it("derives initial values from schema defaults and types", () => {
    const values = defaultSettingsFromSchema({
      sections: [
        {
          id: "s",
          title: "S",
          fields: [
            { key: "enabled", label: "Enabled", type: "boolean", default: true },
            { key: "off", label: "Off", type: "boolean" },
            { key: "speed", label: "Speed", type: "range", min: 1, max: 10, default: 4.5 },
            { key: "rate", label: "Rate", type: "number", min: 2, max: 60 },
            {
              key: "mode",
              label: "Mode",
              type: "select",
              options: [
                { label: "Auto", value: "auto" },
                { label: "Manual", value: "manual" },
              ],
            },
            { key: "label", label: "Label", type: "string" },
            { key: "calibrate", label: "Calibrate", type: "action" },
          ],
        },
      ],
    })
    expect(values).toEqual({
      enabled: true,
      off: false,
      speed: 4.5,
      rate: 2,
      mode: "auto",
      label: "",
    })
    expect(values).not.toHaveProperty("calibrate")
    expect(defaultSettingsFromSchema(undefined)).toEqual({})
  })
})
