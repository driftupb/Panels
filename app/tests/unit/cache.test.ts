import { describe, expect, it, vi } from "vitest"
import {
  AssetCache,
  MemoryCacheStorage,
  resolveAssetUrl,
  type CacheStorage,
} from "$lib/robot/cache"
import type { RobotInfo, RobotManifest, TransportAdapter } from "@panels/sdk"
import { AuthError } from "$lib/transports/errors"

function manifestWith(version: string, assets: { path: string; kind: any; sha256: string; content: string }[]): RobotManifest {
  return {
    assetsVersion: version,
    assets: assets.map((a) => ({ path: a.path, kind: a.kind, sha256: a.sha256 })),
    widgets: [],
    navlets: [],
    templates: [],
    settingsSchema: { sections: [] },
  }
}

const info: RobotInfo = {
  id: "robot-x",
  name: "X",
  edition: "X Edition",
  transport: "http",
  protocolVersion: 1,
  assetsVersion: "v1",
  auth: { mode: "none" },
  capabilities: { ws: false, batch: false, settings: false, declarativeOnly: false },
  limits: { maxConcurrentRequests: 2, maxTelemetryHz: 5 },
}

async function sha(content: string) {
  const bytes = new TextEncoder().encode(content)
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

function makeTransport(files: Record<string, { content: string; etag?: string }>) {
  const calls: string[] = []
  const transport = {
    fetchAsset: vi.fn(async (path: string, init?: RequestInit) => {
      calls.push(path)
      const file = files[path]
      if (!file) return new Response("missing", { status: 404 })
      const ifNoneMatch = (init?.headers as Record<string, string> | undefined)?.["if-none-match"]
      if (file.etag && ifNoneMatch === file.etag) return new Response(null, { status: 304 })
      return new Response(file.content, {
        status: 200,
        headers: { "content-type": "text/plain", etag: file.etag ?? `"${path}"` },
      })
    }),
  } as unknown as TransportAdapter
  return { transport, calls }
}

describe("AssetCache", () => {
  it("downloads once, reuses unchanged files with zero downloads on version match", async () => {
    const cache = new AssetCache(new MemoryCacheStorage())
    const a = { path: "/panels/v1/assets/a.js", kind: "bundle" as const, content: "a-v1" }
    const b = { path: "/panels/v1/assets/b.css", kind: "style" as const, content: "b-v1" }
    const m1 = manifestWith("v1", [
      { ...a, sha256: await sha(a.content) },
      { ...b, sha256: await sha(b.content) },
    ])
    const { transport, calls } = makeTransport({
      [a.path]: { content: a.content },
      [b.path]: { content: b.content },
    })
    await cache.saveInfo("robot-x", info)
    const r1 = await cache.sync("robot-x", m1, transport)
    expect(r1.downloaded).toBe(2)
    expect(r1.reused).toBe(0)
    expect(calls).toHaveLength(2)

    calls.length = 0
    const r2 = await cache.sync("robot-x", m1, transport)
    expect(r2.downloaded).toBe(0)
    expect(r2.reused).toBe(2)
    expect(calls).toHaveLength(0)
    expect(await cache.getText("robot-x", a.path)).toBe("a-v1")
  })

  it("downloads only changed files on manifest update and removes deleted assets", async () => {
    const cache = new AssetCache(new MemoryCacheStorage())
    const a = { path: "/panels/v1/assets/a.js", kind: "bundle" as const, content: "a-v1" }
    const b = { path: "/panels/v1/assets/b.css", kind: "style" as const, content: "b-v1" }
    const c = { path: "/panels/v1/assets/c.json", kind: "static" as const, content: "{}" }
    const m1 = manifestWith("v1", [
      { ...a, sha256: await sha(a.content) },
      { ...b, sha256: await sha(b.content) },
      { ...c, sha256: await sha(c.content) },
    ])
    const files: Record<string, { content: string }> = {
      [a.path]: { content: a.content },
      [b.path]: { content: b.content },
      [c.path]: { content: c.content },
    }
    const { transport, calls } = makeTransport(files)
    const storage = new MemoryCacheStorage()
    const cache2 = new AssetCache(storage)
    await cache2.sync("robot-x", m1, transport)
    calls.length = 0
    files[a.path] = { content: "a-v2" }

    const m2 = manifestWith("v2", [
      { ...a, sha256: await sha("a-v2") },
      { ...b, sha256: await sha(b.content) },
    ])
    const r2 = await cache2.sync("robot-x", m2, transport)
    expect(r2.downloaded).toBe(1)
    expect(r2.downloadedPaths).toEqual([a.path])
    expect(r2.reused).toBe(1)
    expect(r2.removed).toBe(1)
    expect(calls).toEqual([a.path])
    expect(await cache2.getText("robot-x", a.path)).toBe("a-v2")
    expect(await storage.readFile("robot-x", c.path)).toBeNull()
  })

  it("falls back to conditional ETag requests when sha256 is absent", async () => {
    const cache = new AssetCache(new MemoryCacheStorage())
    const a = { path: "/panels/v1/assets/a.js", kind: "bundle" as const, content: "a" }
    const manifest: RobotManifest = {
      assetsVersion: "v1",
      assets: [{ path: a.path, kind: "bundle", etag: '"etag-1"' }],
      widgets: [],
      navlets: [],
      templates: [],
    }
    const { transport, calls } = makeTransport({ [a.path]: { content: "a", etag: '"etag-1"' } })
    const r1 = await cache.sync("robot-x", manifest, transport)
    expect(r1.downloaded).toBe(1)
    expect(r1.index.files[a.path].etag).toBe('"etag-1"')
    calls.length = 0
    const m2: RobotManifest = {
      ...manifest,
      assetsVersion: "v2",
      assets: [{ path: a.path, kind: "bundle" }],
    }
    const r2 = await cache.sync("robot-x", m2, transport)
    expect(calls).toEqual([a.path])
    expect(r2.downloaded).toBe(0)
    expect(r2.reused).toBe(1)
  })

  it("recovers from a corrupted cached file by re-downloading it", async () => {
    const storage = new MemoryCacheStorage()
    const cache = new AssetCache(storage)
    const a = { path: "/panels/v1/assets/a.js", kind: "bundle" as const, content: "good" }
    const manifest = manifestWith("v1", [{ ...a, sha256: await sha(a.content) }])
    const { transport } = makeTransport({ [a.path]: { content: "good" } })
    await cache.sync("robot-x", manifest, transport)
    // Corrupt the stored bytes while leaving the index intact.
    await storage.writeFile("robot-x", a.path, new TextEncoder().encode("evil"))
    const { transport: transport2, calls } = makeTransport({ [a.path]: { content: "good" } })
    const r2 = await cache.sync("robot-x", manifest, transport2)
    expect(r2.downloaded).toBe(1)
    expect(calls).toEqual([a.path])
    expect(await cache.getText("robot-x", a.path)).toBe("good")
  })

  it("rejects mismatched sha256 downloads and supports offline cached loading", async () => {
    const storage = new MemoryCacheStorage()
    const cache = new AssetCache(storage)
    const a = { path: "/panels/v1/assets/a.js", kind: "bundle" as const, content: "expected" }
    const manifest = manifestWith("v1", [{ ...a, sha256: await sha("expected") }])
    const { transport } = makeTransport({ [a.path]: { content: "tampered" } })
    await expect(cache.sync("robot-x", manifest, transport)).rejects.toThrow(/SHA-256 mismatch/)
    expect(await storage.readFile("robot-x", a.path)).toBeNull()

    const good = makeTransport({ [a.path]: { content: "expected" } })
    await cache.saveInfo("robot-x", info)
    await cache.sync("robot-x", manifest, good.transport)
    const offline = await cache.loadOffline("robot-x")
    expect(offline?.manifest.assetsVersion).toBe("v1")
    expect(offline?.info.id).toBe("robot-x")
    expect(await cache.getText("robot-x", a.path)).toBe("expected")
  })

  it("leaves the previous cache intact when a mid-sync download fails", async () => {
    const storage = new MemoryCacheStorage()
    const cache = new AssetCache(storage)
    const a = { path: "/panels/v1/assets/a.js", kind: "bundle" as const, content: "a-v1" }
    const b = { path: "/panels/v1/assets/b.js", kind: "bundle" as const, content: "b-v1" }
    const m1 = manifestWith("v1", [
      { ...a, sha256: await sha(a.content) },
      { ...b, sha256: await sha(b.content) },
    ])
    const good = makeTransport({
      [a.path]: { content: a.content },
      [b.path]: { content: b.content },
    })
    await cache.saveInfo("robot-x", info)
    await cache.sync("robot-x", m1, good.transport)

    const m2 = manifestWith("v2", [
      { ...a, sha256: await sha("a-v2") },
      { ...b, sha256: await sha("b-v2") },
    ])
    const flaky = {
      fetchAsset: vi.fn(async (path: string) => {
        if (path === b.path) return new Response("boom", { status: 500 })
        return new Response("a-v2", { status: 200, headers: { "content-type": "text/javascript" } })
      }),
    } as unknown as TransportAdapter
    await expect(cache.sync("robot-x", m2, flaky)).rejects.toThrow(/Asset download failed/)
    // Old index + files remain intact and loadable offline.
    const index = await cache.loadOffline("robot-x")
    expect(index?.manifest.assetsVersion).toBe("v1")
    expect(await cache.getText("robot-x", a.path)).toBe("a-v1")
    expect(await cache.getText("robot-x", b.path)).toBe("b-v1")
  })

  it("preserves AuthError during asset sync and validates offline index consistency", async () => {
    const storage = new MemoryCacheStorage()
    const cache = new AssetCache(storage)
    const a = { path: "/panels/v1/assets/a.js", kind: "bundle" as const, content: "a" }
    const manifest = manifestWith("v1", [{ ...a, sha256: await sha("a") }])
    const unauthorized = {
      fetchAsset: vi.fn(async () => {
        throw new AuthError("account", "Token expired")
      }),
    } as unknown as TransportAdapter
    await expect(cache.sync("robot-x", manifest, unauthorized)).rejects.toBeInstanceOf(AuthError)

    await cache.saveInfo("robot-x", info)
    const good = makeTransport({ [a.path]: { content: "a" } })
    await cache.sync("robot-x", manifest, good.transport)
    // Mismatched manifest/index versions must not be served offline.
    storage.manifests.set("robot-x", { ...manifest, assetsVersion: "v2" })
    expect(await cache.loadOffline("robot-x")).toBeNull()
  })

  it("resolves optional external assetsBaseUrl", () => {
    expect(resolveAssetUrl({}, "/panels/v1/assets/icon.svg")).toBe("/panels/v1/assets/icon.svg")
    expect(
      resolveAssetUrl({ assetsBaseUrl: "https://cdn.example/assets/" }, "/panels/v1/assets/icon.svg"),
    ).toBe("https://cdn.example/assets/icon.svg")
    expect(resolveAssetUrl({ assetsBaseUrl: "https://cdn.example/base" }, "/other.json")).toBe(
      "https://cdn.example/base/other.json",
    )
    expect(resolveAssetUrl({ assetsBaseUrl: "https://cdn.example" }, "https://x/y.js")).toBe("https://x/y.js")
  })
})
