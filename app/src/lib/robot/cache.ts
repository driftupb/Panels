import type { AuthCredentials, RobotInfo, RobotManifest, TransportAdapter } from "@panels/sdk"
import { AuthError } from "$lib/transports/errors"

export interface CachedFileMeta {
  sha256?: string
  etag?: string
  contentType: string
  size: number
}

export interface CacheIndex {
  assetsVersion: string
  files: Record<string, CachedFileMeta>
  updatedAt: number
}

export interface CacheStorage {
  readIndex(robotId: string): Promise<CacheIndex | null>
  writeIndex(robotId: string, index: CacheIndex): Promise<void>
  readFile(robotId: string, assetPath: string): Promise<Uint8Array | null>
  writeFile(
    robotId: string,
    assetPath: string,
    bytes: Uint8Array,
    expectedSha256?: string,
  ): Promise<void>
  deleteFile(robotId: string, assetPath: string): Promise<void>
  readManifest(robotId: string): Promise<RobotManifest | null>
  writeManifest(robotId: string, manifest: RobotManifest): Promise<void>
  readInfo(robotId: string): Promise<RobotInfo | null>
  writeInfo(robotId: string, info: RobotInfo): Promise<void>
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

const PREFIX = "panels-cache"

function key(robotId: string, suffix: string) {
  return `${PREFIX}:${robotId}:${suffix}`
}

/** Browser fallback storage; in Tauri the same interface is backed by Rust's on-disk cache. */
export class LocalStorageCacheStorage implements CacheStorage {
  async readIndex(robotId: string) {
    const raw = localStorage.getItem(key(robotId, "index"))
    if (!raw) return null
    try {
      return JSON.parse(raw) as CacheIndex
    } catch {
      return null
    }
  }
  async writeIndex(robotId: string, index: CacheIndex) {
    localStorage.setItem(key(robotId, "index"), JSON.stringify(index))
  }
  async readFile(robotId: string, assetPath: string) {
    const raw = localStorage.getItem(key(robotId, `file:${assetPath}`))
    if (raw === null) return null
    try {
      return base64ToBytes(raw)
    } catch {
      return null
    }
  }
  async writeFile(robotId: string, assetPath: string, bytes: Uint8Array) {
    localStorage.setItem(key(robotId, `file:${assetPath}`), bytesToBase64(bytes))
  }
  async deleteFile(robotId: string, assetPath: string) {
    localStorage.removeItem(key(robotId, `file:${assetPath}`))
  }
  async readManifest(robotId: string) {
    const raw = localStorage.getItem(key(robotId, "manifest"))
    if (!raw) return null
    try {
      return JSON.parse(raw) as RobotManifest
    } catch {
      return null
    }
  }
  async writeManifest(robotId: string, manifest: RobotManifest) {
    localStorage.setItem(key(robotId, "manifest"), JSON.stringify(manifest))
  }
  async readInfo(robotId: string) {
    const raw = localStorage.getItem(key(robotId, "info"))
    if (!raw) return null
    try {
      return JSON.parse(raw) as RobotInfo
    } catch {
      return null
    }
  }
  async writeInfo(robotId: string, info: RobotInfo) {
    localStorage.setItem(key(robotId, "info"), JSON.stringify(info))
  }
}

/** In-memory implementation used by unit tests. */
export class MemoryCacheStorage implements CacheStorage {
  indices = new Map<string, CacheIndex>()
  files = new Map<string, Uint8Array>()
  manifests = new Map<string, RobotManifest>()
  infos = new Map<string, RobotInfo>()

  async readIndex(robotId: string) {
    const v = this.indices.get(robotId)
    return v ? structuredClone(v) : null
  }
  async writeIndex(robotId: string, index: CacheIndex) {
    this.indices.set(robotId, structuredClone(index))
  }
  async readFile(robotId: string, assetPath: string) {
    const v = this.files.get(`${robotId}:${assetPath}`)
    return v ? new Uint8Array(v) : null
  }
  async writeFile(robotId: string, assetPath: string, bytes: Uint8Array) {
    this.files.set(`${robotId}:${assetPath}`, new Uint8Array(bytes))
  }
  async deleteFile(robotId: string, assetPath: string) {
    this.files.delete(`${robotId}:${assetPath}`)
  }
  async readManifest(robotId: string) {
    return this.manifests.get(robotId) ?? null
  }
  async writeManifest(robotId: string, manifest: RobotManifest) {
    this.manifests.set(robotId, structuredClone(manifest))
  }
  async readInfo(robotId: string) {
    return this.infos.get(robotId) ?? null
  }
  async writeInfo(robotId: string, info: RobotInfo) {
    this.infos.set(robotId, structuredClone(info))
  }
}

export interface SyncResult {
  downloaded: number
  reused: number
  removed: number
  downloadedPaths: string[]
  index: CacheIndex
}

export interface OfflineRobot {
  info: RobotInfo
  manifest: RobotManifest
  index: CacheIndex
}

export function resolveAssetUrl(
  manifest: Pick<RobotManifest, "assetsBaseUrl">,
  assetPath: string,
): string {
  if (/^https?:\/\//i.test(assetPath)) return assetPath
  if (!manifest.assetsBaseUrl) return assetPath
  const base = manifest.assetsBaseUrl.replace(/\/+$/, "")
  const prefix = "/panels/v1/assets/"
  if (assetPath.startsWith(prefix)) {
    return `${base}/${assetPath.slice(prefix.length)}`
  }
  return `${base}${assetPath.startsWith("/") ? assetPath : `/${assetPath}`}`
}

export function contentTypeForPath(path: string): string {
  const ext = path.split("?")[0].split(".").pop()?.toLowerCase()
  if (ext === "js" || ext === "mjs") return "text/javascript"
  if (ext === "css") return "text/css"
  if (ext === "svg") return "image/svg+xml"
  if (ext === "json") return "application/json"
  if (ext === "png") return "image/png"
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg"
  if (ext === "webp") return "image/webp"
  if (ext === "wasm") return "application/wasm"
  if (ext === "html") return "text/html"
  return "application/octet-stream"
}

async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  try {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) return null
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const digest = await subtle.digest("SHA-256", copy.buffer)
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
  } catch {
    return null
  }
}

export interface SyncOptions {
  baseUrl?: string
  credentials?: AuthCredentials
  /** Override for tests. */
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>
}

export class AssetCache {
  storage: CacheStorage
  private blobUrls = new Map<string, { url: string; path: string }>()

  constructor(storage: CacheStorage) {
    this.storage = storage
  }

  async sync(
    robotId: string,
    manifest: RobotManifest,
    transport: TransportAdapter,
    options: SyncOptions = {},
  ): Promise<SyncResult> {
    const previous = (await this.storage.readIndex(robotId)) ?? {
      assetsVersion: "",
      files: {},
      updatedAt: 0,
    }
    const sameVersion = previous.assetsVersion === manifest.assetsVersion
    const nextFiles: Record<string, CachedFileMeta> = {}
    const wanted = new Set(manifest.assets.map((a) => a.path))
    let reused = 0
    const downloadedPaths: string[] = []
    const staged: {
      path: string
      bytes: Uint8Array
      meta: CachedFileMeta
      expectedSha?: string
    }[] = []

    for (const entry of manifest.assets) {
      const existing = previous.files[entry.path]
      const existingBytes = existing ? await this.storage.readFile(robotId, entry.path) : null
      const exists = existingBytes !== null && existingBytes.byteLength > 0

      // Verify cached bytes whenever index metadata exists (corruption recovery).
      let cacheValid = exists && Boolean(existing)
      if (cacheValid && existing) {
        if (entry.sha256 && existing.sha256 && existing.sha256 !== entry.sha256) {
          cacheValid = false
        }
        if (cacheValid) {
          const actual = await sha256Hex(existingBytes!)
          if (existing.sha256 && actual && actual !== existing.sha256) cacheValid = false
          if (entry.sha256 && actual && actual !== entry.sha256) cacheValid = false
        }
      }

      const hashMatches = Boolean(entry.sha256 && existing?.sha256 === entry.sha256)
      const etagMatches = Boolean(entry.etag && existing?.etag === entry.etag)
      if (cacheValid && (sameVersion || hashMatches || etagMatches)) {
        nextFiles[entry.path] = existing!
        reused += 1
        continue
      }

      // Conditional request when we only have an ETag to compare.
      const headers: Record<string, string> = {}
      if (cacheValid && existing?.etag) headers["if-none-match"] = existing.etag
      const url = resolveAssetUrl(manifest, entry.path)
      let response: Response
      try {
        if (options.fetcher) {
          response = await options.fetcher(url, { headers })
        } else {
          response = await transport.fetchAsset(url, { headers })
        }
      } catch (error) {
        // Preserve auth errors so the manager prompts for re-login instead of offline fallback.
        if (error instanceof AuthError) throw error
        throw new Error(
          `Asset download failed for ${entry.path}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }

      if (response.status === 304 && existing) {
        nextFiles[entry.path] = existing
        reused += 1
        continue
      }
      if (!response.ok) {
        if (response.status === 401) throw new AuthError("unauthorized", "Asset download unauthorized", 401)
        throw new Error(`Asset download failed for ${entry.path}: HTTP ${response.status}`)
      }

      const bytes = new Uint8Array(await response.arrayBuffer())
      const actualSha = await sha256Hex(bytes)
      if (entry.sha256) {
        if (actualSha && actualSha !== entry.sha256) {
          throw new Error(`SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}`)
        }
        if (!actualSha && !options.fetcher) {
          // Without WebCrypto, let the native cache verify on write when available.
        }
      }
      const digest = actualSha ?? entry.sha256 ?? null
      const contentType = response.headers.get("content-type") ?? contentTypeForPath(entry.path)
      const meta: CachedFileMeta = {
        sha256: digest ?? undefined,
        etag: response.headers.get("etag") ?? entry.etag,
        contentType,
        size: bytes.byteLength,
      }
      staged.push({ path: entry.path, bytes, meta, expectedSha: entry.sha256 ?? digest ?? undefined })
      nextFiles[entry.path] = meta
      downloadedPaths.push(entry.path)
    }

    // Commit phase: only after every download/verification succeeded do we mutate cache contents.
    let removed = 0
    for (const oldPath of Object.keys(previous.files)) {
      if (!wanted.has(oldPath)) {
        await this.storage.deleteFile(robotId, oldPath)
        this.invalidateBlobUrl(robotId, oldPath)
        removed += 1
      }
    }
    for (const item of staged) {
      await this.storage.writeFile(robotId, item.path, item.bytes, item.expectedSha)
      this.invalidateBlobUrl(robotId, item.path)
    }

    const index: CacheIndex = {
      assetsVersion: manifest.assetsVersion,
      files: nextFiles,
      updatedAt: Date.now(),
    }
    await this.storage.writeIndex(robotId, index)
    await this.storage.writeManifest(robotId, manifest)
    return {
      downloaded: staged.length,
      reused,
      removed,
      downloadedPaths,
      index,
    }
  }

  async loadOffline(robotId: string): Promise<OfflineRobot | null> {
    const [manifest, info, index] = await Promise.all([
      this.storage.readManifest(robotId),
      this.storage.readInfo(robotId),
      this.storage.readIndex(robotId),
    ])
    if (!manifest || !info || !index) return null
    if (manifest.assetsVersion !== index.assetsVersion) return null
    if (info.id !== robotId) return null
    if (!Array.isArray(manifest.assets) || !Array.isArray(manifest.widgets)) return null
    for (const asset of manifest.assets) {
      const meta = index.files[asset.path]
      if (!meta) return null
      const bytes = await this.storage.readFile(robotId, asset.path)
      if (!bytes || bytes.byteLength === 0) return null
      if (meta.sha256) {
        const actual = await sha256Hex(bytes)
        if (actual && actual !== meta.sha256) return null
      }
    }
    return { manifest, info, index }
  }

  async saveInfo(robotId: string, info: RobotInfo) {
    await this.storage.writeInfo(robotId, info)
  }

  async readBytes(robotId: string, assetPath: string): Promise<Uint8Array> {
    const bytes = await this.storage.readFile(robotId, assetPath)
    if (!bytes) throw new Error(`Asset not cached: ${assetPath}`)
    return bytes
  }

  async getText(robotId: string, assetPath: string): Promise<string> {
    const bytes = await this.readBytes(robotId, assetPath)
    return new TextDecoder().decode(bytes)
  }

  async getBlobUrl(robotId: string, assetPath: string): Promise<string> {
    const cacheKey = `${robotId}:${assetPath}`
    const existing = this.blobUrls.get(cacheKey)
    if (existing) return existing.url
    const index = await this.storage.readIndex(robotId)
    const meta = index?.files[assetPath]
    const bytes = await this.readBytes(robotId, assetPath)
    const type = meta?.contentType ?? contentTypeForPath(assetPath)
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const url = URL.createObjectURL(new Blob([copy], { type }))
    this.blobUrls.set(cacheKey, { url, path: assetPath })
    return url
  }

  async getDataUrl(robotId: string, assetPath: string): Promise<string> {
    const index = await this.storage.readIndex(robotId)
    const meta = index?.files[assetPath]
    const bytes = await this.readBytes(robotId, assetPath)
    const type = meta?.contentType ?? contentTypeForPath(assetPath)
    return `data:${type};base64,${bytesToBase64(bytes)}`
  }

  invalidateBlobUrl(robotId: string, assetPath: string) {
    const cacheKey = `${robotId}:${assetPath}`
    const entry = this.blobUrls.get(cacheKey)
    if (!entry) return
    this.blobUrls.delete(cacheKey)
    try {
      URL.revokeObjectURL(entry.url)
    } catch {
      // ignore
    }
  }

  revokeRobot(robotId: string) {
    for (const [key, entry] of this.blobUrls) {
      if (!key.startsWith(`${robotId}:`)) continue
      try {
        URL.revokeObjectURL(entry.url)
      } catch {
        // ignore
      }
      this.blobUrls.delete(key)
    }
  }
}

export function createBrowserCacheStorage(): CacheStorage {
  return new LocalStorageCacheStorage()
}
