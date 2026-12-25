export interface LayoutStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface StoredLayoutPresets {
  selected: number
  data: {
    name: string
    widgets: any[]
    navlets: any[]
  }[]
}

export function layoutKey(robotId: string): string {
  return `layout:${robotId}`
}

export function loadLayoutPresets(
  robotId: string,
  storage: LayoutStorageLike | null = typeof localStorage !== "undefined" ? localStorage : null,
): StoredLayoutPresets | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(layoutKey(robotId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredLayoutPresets
    if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) return null
    const selected = Number.isInteger(parsed.selected)
      ? Math.min(Math.max(0, parsed.selected), parsed.data.length - 1)
      : 0
    return {
      selected,
      data: parsed.data.map((preset) => ({
        name: String(preset?.name ?? "Layout"),
        widgets: Array.isArray(preset?.widgets) ? preset.widgets : [],
        navlets: Array.isArray(preset?.navlets) ? preset.navlets : [],
      })),
    }
  } catch {
    return null
  }
}

export function saveLayoutPresets(
  robotId: string,
  presets: StoredLayoutPresets,
  storage: LayoutStorageLike | null = typeof localStorage !== "undefined" ? localStorage : null,
) {
  if (!storage) return
  try {
    storage.setItem(layoutKey(robotId), JSON.stringify(presets))
  } catch {
    // Storage quota/security errors should not break the workspace.
  }
}

export function clearLayoutPresets(
  robotId: string,
  storage: Pick<LayoutStorageLike, "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
) {
  // localStorage has no removeItem in the narrow interface; write an empty marker.
  if (!storage) return
  try {
    storage.setItem(layoutKey(robotId), "")
  } catch {
    // ignore
  }
}
