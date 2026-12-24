import { describe, expect, it } from "vitest"
import {
  applyDeadzone,
  normalizeGamepad,
  normalizeSwitch,
  snapshotsEqual,
} from "$lib/robot/input"

describe("unified input normalization", () => {
  it("normalizes gamepad axes, trigger values and deadzone", () => {
    const pad = {
      id: "Xbox Wireless Controller",
      connected: true,
      axes: [0.05, -0.6, 0.8, 0.2],
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
    }
    pad.buttons[0] = { pressed: true, value: 1 }
    pad.buttons[4] = { pressed: true, value: 1 }
    pad.buttons[6] = { pressed: false, value: 0.7 }
    pad.buttons[7] = { pressed: false, value: 0.25 }
    const snap = normalizeGamepad(pad, 1000)
    expect(snap.connected).toBe(true)
    expect(snap.source).toBe("gamepad")
    expect(snap.id).toBe("Xbox Wireless Controller")
    expect(snap.buttons.A).toBe(true)
    expect(snap.buttons.LB).toBe(true)
    expect(snap.buttons.B).toBe(false)
    expect(snap.axes.leftX).toBe(0) // inside deadzone
    expect(snap.axes.leftY).toBeGreaterThan(0.5) // inverted Y
    expect(snap.axes.rightX).toBeGreaterThan(0.5)
    expect(snap.axes.rightY).toBeLessThan(0) // 0.2 inverted -> negative
    expect(snap.axes.l2).toBeCloseTo(0.7)
    expect(snap.axes.r2).toBeCloseTo(0.25)
    expect(snap.timestamp).toBe(1000)
  })

  it("returns a disconnected neutral snapshot when no gamepad exists", () => {
    const snap = normalizeGamepad(null, 42)
    expect(snap.connected).toBe(false)
    expect(snap.source).toBe("none")
    expect(snap.axes.leftX).toBe(0)
    expect(snap.timestamp).toBe(42)
  })

  it("normalizes Switch Joy-Con/Pro buttons and axes into the unified layout", () => {
    const snap = normalizeSwitch(
      {
        buttons: { pressed: ["A", "ZL", "MINUS", "UP"] },
        axes: { leftX: 1, leftY: -0.5, rightX: 0.02, rightY: 0.25, l2: 0, r2: 0.8, hatX: 1, hatY: 0 },
        timestamp: 555,
      },
      "Switch Pro Controller",
      555,
    )
    expect(snap.connected).toBe(true)
    expect(snap.source).toBe("switch")
    expect(snap.id).toBe("Switch Pro Controller")
    expect(snap.buttons.A).toBe(true)
    expect(snap.buttons.LT).toBe(true) // ZL maps to LT
    expect(snap.buttons.Back).toBe(true) // MINUS maps to Back
    expect(snap.buttons.DPadUp).toBe(true)
    expect(snap.buttons.DPadRight).toBe(true) // hatX = 1
    expect(snap.buttons.RB).toBe(false)
    expect(snap.axes.leftX).toBe(1)
    expect(snap.axes.leftY).toBeCloseTo(-((0.5 - 0.12) / 0.88))
    expect(snap.axes.r2).toBeCloseTo(0.8)
    expect(snap.timestamp).toBe(555)
  })

  it("applies deadzone symmetrically", () => {
    expect(applyDeadzone(0.1)).toBe(0)
    expect(applyDeadzone(-0.1)).toBe(0)
    expect(applyDeadzone(0.56)).toBeCloseTo(0.5)
    expect(applyDeadzone(-0.56)).toBeCloseTo(-0.5)
  })

  it("detects snapshot equality independent of timestamps", () => {
    const a = normalizeGamepad(
      { id: "pad", connected: true, axes: [0.5, 0, 0, 0], buttons: [{ pressed: true }, ...Array(16).fill({ pressed: false })] },
      1,
    )
    const b = { ...a, timestamp: 999 }
    expect(snapshotsEqual(a, b)).toBe(true)
    const c = normalizeGamepad(
      { id: "pad", connected: true, axes: [0.5, 0, 0, 0], buttons: [{ pressed: false }, ...Array(16).fill({ pressed: false })] },
      2,
    )
    expect(snapshotsEqual(a, c)).toBe(false)
  })
})
