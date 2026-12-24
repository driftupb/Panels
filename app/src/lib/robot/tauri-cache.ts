import type { RobotInfo, RobotManifest } from "@panels/sdk"
import { invokeTauri } from "$lib/backend"
import type { CacheIndex, CacheStorage } from "./cache"

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Tauri-backed on-disk asset cache. The Rust side owns atomic file writes,
 * SHA verification/index bookkeeping and the per-robot directory layout under
 * `<app_cache_dir>/robots/<robot_id>/`.
 */
export class TauriCacheStorage implements CacheStorage {
  async readIndex(robotId: string) {
    const raw = await invokeTauri<string | null>("cache_read_index", { robotId })
    if (!raw) return null
    try {
      return JSON.parse(raw) as CacheIndex
    } catch {
      return null
    }
  }
  async writeIndex(robotId: string, index: CacheIndex) {
    await invokeTauri("cache_write_index", { robotId, json: JSON.stringify(index) })
  }
  async readFile(robotId: string, assetPath: string) {
    const encoded = await invokeTauri<string | null>("cache_read_file", { robotId, path: assetPath })
    return encoded ? fromBase64(encoded) : null
  }
  async writeFile(robotId: string, assetPath: string, bytes: Uint8Array, expectedSha256?: string) {
    await invokeTauri("cache_write_file", {
      robotId,
      path: assetPath,
      base64: toBase64(bytes),
      expectedSha256: expectedSha256 ?? null,
    })
  }
  async deleteFile(robotId: string, assetPath: string) {
    await invokeTauri("cache_delete_file", { robotId, path: assetPath })
  }
  async readManifest(robotId: string) {
    const raw = await invokeTauri<string | null>("cache_read_meta", { robotId, name: "manifest" })
    if (!raw) return null
    try {
      return JSON.parse(raw) as RobotManifest
    } catch {
      return null
    }
  }
  async writeManifest(robotId: string, manifest: RobotManifest) {
    await invokeTauri("cache_write_meta", { robotId, name: "manifest", json: JSON.stringify(manifest) })
  }
  async readInfo(robotId: string) {
    const raw = await invokeTauri<string | null>("cache_read_meta", { robotId, name: "info" })
    if (!raw) return null
    try {
      return JSON.parse(raw) as RobotInfo
    } catch {
      return null
    }
  }
  async writeInfo(robotId: string, info: RobotInfo) {
    await invokeTauri("cache_write_meta", { robotId, name: "info", json: JSON.stringify(info) })
  }
}
