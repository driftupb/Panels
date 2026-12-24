export function isTauriRuntime(): boolean {
  if (typeof window === "undefined") return false
  return Boolean((window as any).__TAURI_INTERNALS__ ?? (window as any).__TAURI__)
}

export async function invokeTauri<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const core = await import("@tauri-apps/api/core")
  return core.invoke<T>(command, args)
}

export function readJson<T>(key: string, fallback: T): T {
  try {
    if (typeof localStorage === "undefined") return fallback
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function writeJson(key: string, value: unknown) {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // storage may be unavailable/full
  }
}

export function removeKey(key: string) {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key)
  } catch {
    // ignore
  }
}
