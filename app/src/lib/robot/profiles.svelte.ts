import type { SavedRobotProfile } from "@panels/sdk"
import { invokeTauri, isTauriRuntime, readJson, removeKey, writeJson } from "$lib/backend"

const KEY = "panels-profiles"
const ACTIVE_KEY = "panels-active-robot"

class ProfilesStore {
  profiles = $state<SavedRobotProfile[]>([])

  async load() {
    const stored = readJson<SavedRobotProfile[]>(KEY, [])
    this.profiles = Array.isArray(stored) ? stored : []
    if (isTauriRuntime()) {
      try {
        const list = await invokeTauri<SavedRobotProfile[]>("profiles_list")
        if (Array.isArray(list) && list.length > 0) this.profiles = list
      } catch {
        // localStorage fallback remains authoritative if native storage is unavailable
      }
    }
  }

  private persist() {
    const tauri = isTauriRuntime()
    if (tauri) {
      // In Tauri, credentials live in the native profile store (0600 on Unix),
      // not in webview-visible localStorage.
      writeJson(
        KEY,
        this.profiles.map((p) => ({ ...p, credentials: undefined })),
      )
      const plain = JSON.parse(JSON.stringify(this.profiles))
      void invokeTauri("profiles_save", { profiles: plain }).catch(() => {})
    } else {
      writeJson(KEY, this.profiles)
    }
  }

  get(id: string): SavedRobotProfile | undefined {
    return this.profiles.find((p) => p.id === id)
  }

  upsert(profile: SavedRobotProfile) {
    const index = this.profiles.findIndex((p) => p.id === profile.id)
    if (index === -1) this.profiles.push(profile)
    else this.profiles[index] = { ...this.profiles[index], ...profile }
    this.persist()
  }

  update(id: string, patch: Partial<SavedRobotProfile>) {
    const index = this.profiles.findIndex((p) => p.id === id)
    if (index === -1) return
    this.profiles[index] = { ...this.profiles[index], ...patch }
    this.persist()
  }

  remove(id: string) {
    this.profiles = this.profiles.filter((p) => p.id !== id)
    this.persist()
    if (this.lastActiveId === id) this.setLastActiveId(null)
  }

  get lastActiveId(): string | null {
    try {
      return typeof localStorage === "undefined" ? null : localStorage.getItem(ACTIVE_KEY)
    } catch {
      return null
    }
  }

  setLastActiveId(id: string | null) {
    if (id === null) removeKey(ACTIVE_KEY)
    else {
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem(ACTIVE_KEY, id)
      } catch {
        // ignore
      }
    }
  }

  /** Test helper. */
  reset() {
    this.profiles = []
    removeKey(KEY)
    removeKey(ACTIVE_KEY)
  }
}

export const profiles = new ProfilesStore()
