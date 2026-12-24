import type { InputSnapshot } from "@panels/sdk"

export const INPUT_DEADZONE = 0.12

export const NEUTRAL_INPUT: InputSnapshot = {
  connected: false,
  source: "none",
  id: "No controller connected",
  buttons: {},
  axes: { leftX: 0, leftY: 0, rightX: 0, rightY: 0, l2: 0, r2: 0 },
  timestamp: 0,
}

export function applyDeadzone(value: number, deadzone = INPUT_DEADZONE): number {
  if (!Number.isFinite(value) || Math.abs(value) < deadzone) return 0
  const sign = Math.sign(value)
  return sign * ((Math.abs(value) - deadzone) / (1 - deadzone))
}

export function clampAxis(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(-1, Math.min(1, value))
}

const GAMEPAD_BUTTON_NAMES = [
  "A",
  "B",
  "X",
  "Y",
  "LB",
  "RB",
  "LT",
  "RT",
  "Back",
  "Start",
  "LS",
  "RS",
  "DPadUp",
  "DPadDown",
  "DPadLeft",
  "DPadRight",
  "Home",
]

export interface GamepadLike {
  id?: string
  connected?: boolean
  axes?: readonly number[]
  buttons?: readonly { pressed?: boolean; value?: number }[]
}

/** Normalizes a browser Gamepad (standard mapping) into the unified input snapshot. */
export function normalizeGamepad(
  pad: GamepadLike | null | undefined,
  timestamp = Date.now(),
): InputSnapshot {
  if (!pad || pad.connected === false) {
    return { ...NEUTRAL_INPUT, timestamp }
  }
  const axesRaw = pad.axes ?? []
  const buttonsRaw = pad.buttons ?? []
  const buttons: Record<string, boolean> = {}
  GAMEPAD_BUTTON_NAMES.forEach((name, index) => {
    const button = buttonsRaw[index]
    buttons[name] = Boolean(button?.pressed ?? (button?.value ?? 0) > 0.5)
  })
  const l2 = clampAxis(buttonsRaw[6]?.value ?? (buttonsRaw[6]?.pressed ? 1 : 0))
  const r2 = clampAxis(buttonsRaw[7]?.value ?? (buttonsRaw[7]?.pressed ? 1 : 0))
  return {
    connected: true,
    source: "gamepad",
    id: pad.id || "Gamepad",
    buttons,
    axes: {
      leftX: applyDeadzone(clampAxis(axesRaw[0] ?? 0)),
      // Gamepad Y axes point down when positive; normalize so up is positive.
      leftY: applyDeadzone(clampAxis(-(axesRaw[1] ?? 0))),
      rightX: applyDeadzone(clampAxis(axesRaw[2] ?? 0)),
      rightY: applyDeadzone(clampAxis(-(axesRaw[3] ?? 0))),
      l2,
      r2,
    },
    timestamp,
  }
}

export interface SwitchSnapshotLike {
  buttons?: { pressed?: string[]; state?: Record<string, boolean> }
  axes?: {
    leftX?: number
    leftY?: number
    rightX?: number
    rightY?: number
    l2?: number
    r2?: number
    hatX?: number
    hatY?: number
  }
  timestamp?: number
}

const SWITCH_BUTTON_MAP: Record<string, string> = {
  A: "A",
  B: "B",
  X: "X",
  Y: "Y",
  L: "LB",
  R: "RB",
  ZL: "LT",
  ZR: "RT",
  MINUS: "Back",
  PLUS: "Start",
  LSTICK: "LS",
  RSTICK: "RS",
  UP: "DPadUp",
  DOWN: "DPadDown",
  LEFT: "DPadLeft",
  RIGHT: "DPadRight",
  HOME: "Home",
  Z: "Z",
}

/** Normalizes a native Switch Joy-Con/Pro controller snapshot into the unified input snapshot. */
export function normalizeSwitch(
  snapshot: SwitchSnapshotLike | null | undefined,
  deviceName = "Nintendo Switch Controller",
  timestamp?: number,
): InputSnapshot {
  if (!snapshot) {
    return { ...NEUTRAL_INPUT, timestamp: timestamp ?? Date.now() }
  }
  const ts = timestamp ?? snapshot.timestamp ?? Date.now()
  const pressed = new Set<string>()
  for (const name of snapshot.buttons?.pressed ?? []) pressed.add(String(name).toUpperCase())
  const state = snapshot.buttons?.state ?? {}
  for (const [name, on] of Object.entries(state)) {
    if (on) pressed.add(name.toUpperCase())
  }
  const buttons: Record<string, boolean> = {}
  for (const [nativeName, unifiedName] of Object.entries(SWITCH_BUTTON_MAP)) {
    if (pressed.has(nativeName)) buttons[unifiedName] = true
  }
  // Ensure every unified button exists for stable shape.
  for (const name of GAMEPAD_BUTTON_NAMES) {
    if (!(name in buttons)) buttons[name] = false
  }
  const hatX = snapshot.axes?.hatX ?? 0
  const hatY = snapshot.axes?.hatY ?? 0
  if (hatX < -0.5) buttons.DPadLeft = true
  if (hatX > 0.5) buttons.DPadRight = true
  if (hatY < -0.5) buttons.DPadDown = true
  if (hatY > 0.5) buttons.DPadUp = true
  return {
    connected: true,
    source: "switch",
    id: deviceName,
    buttons,
    axes: {
      leftX: applyDeadzone(clampAxis(snapshot.axes?.leftX ?? 0)),
      leftY: applyDeadzone(clampAxis(snapshot.axes?.leftY ?? 0)),
      rightX: applyDeadzone(clampAxis(snapshot.axes?.rightX ?? 0)),
      rightY: applyDeadzone(clampAxis(snapshot.axes?.rightY ?? 0)),
      l2: clampAxis(snapshot.axes?.l2 ?? 0),
      r2: clampAxis(snapshot.axes?.r2 ?? 0),
    },
    timestamp: ts,
  }
}

export function snapshotsEqual(a: InputSnapshot, b: InputSnapshot): boolean {
  if (
    a.connected !== b.connected ||
    a.source !== b.source ||
    a.id !== b.id ||
    a.axes.leftX !== b.axes.leftX ||
    a.axes.leftY !== b.axes.leftY ||
    a.axes.rightX !== b.axes.rightX ||
    a.axes.rightY !== b.axes.rightY ||
    a.axes.l2 !== b.axes.l2 ||
    a.axes.r2 !== b.axes.r2
  ) {
    return false
  }
  const aKeys = Object.keys(a.buttons)
  const bKeys = Object.keys(b.buttons)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (Boolean(a.buttons[key]) !== Boolean(b.buttons[key])) return false
  }
  return true
}
