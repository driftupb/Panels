import { createHash } from "node:crypto"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  classifyArtifact,
  publishRemoraRelease,
  remoraPublishKey,
  remoraUpdateKey,
  remoraUrl,
  type RemoraArtifact,
} from "./remora"

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "panels-remora-"))
  tempDirs.push(dir)
  return dir
}

describe("remora config", () => {
  it("defaults to the production store and strips trailing slashes", () => {
    expect(remoraUrl({})).toBe("https://myremora.bylazar.com")
    expect(remoraUrl({ REMORA_URL: "http://127.0.0.1:8080//" })).toBe("http://127.0.0.1:8080")
  })

  it("reads update and publish keys from env or the keys directory", () => {
    const dir = tempDir()
    writeFileSync(join(dir, ".remora-update-key"), " rem_upd_file \n")
    writeFileSync(join(dir, ".remora-publish-key"), " rem_pub_file \n")

    expect(remoraUpdateKey({ REMORA_UPDATE_KEY: " rem_upd_env ", PANELS_KEYS_DIR: dir })).toBe("rem_upd_env")
    expect(remoraUpdateKey({ PANELS_KEYS_DIR: dir })).toBe("rem_upd_file")
    expect(remoraPublishKey({ REMORA_PUBLISH_KEY: " rem_pub_env ", PANELS_KEYS_DIR: dir })).toBe("rem_pub_env")
    expect(remoraPublishKey({ PANELS_KEYS_DIR: dir })).toBe("rem_pub_file")
    expect(() => remoraPublishKey({ PANELS_KEYS_DIR: join(dir, "missing") })).toThrow("REMORA_PUBLISH_KEY is required")
  })
})

describe("classifyArtifact", () => {
  it.each([
    ["Panels_0.1.0_amd64.AppImage", "linux", "x86_64", "appimage", "apps"],
    ["Panels_0.1.0_amd64.deb", "linux", "x86_64", "deb", "apps"],
    ["panels-0.1.0-1.x86_64.rpm", "linux", "x86_64", "rpm", "apps"],
    ["Panels_0.1.0_x64_en-US.msi", "windows", "x86_64", "msi", "apps"],
    ["panels_0.1.0_x64-setup.exe", "windows", "x86_64", "exe", "apps"],
    ["panels-0.1.0-android-arm64.apk", "android", "aarch64", "apk", "apps"],
    ["panels-0.1.0-android-switch-arm64.apk", "android", "aarch64", "apk", "android-switch"],
    ["panels-0.1.0-android-switch-x86_64.apk", "android", "x86_64", "apk", "android-switch"],
  ])("classifies %s", (name, platform, arch, kind, component) => {
    expect(classifyArtifact(name)).toEqual({ platform, arch, kind, component })
  })

  it("ignores signatures, checksums and unknown files", () => {
    expect(classifyArtifact("Panels_0.1.0_amd64.AppImage.sig")).toBeNull()
    expect(classifyArtifact("SHA256SUMS")).toBeNull()
    expect(classifyArtifact("Panels_0.1.0_amd64.AppImage.sha256")).toBeNull()
    expect(classifyArtifact("notes.txt")).toBeNull()
  })
})

describe("publishRemoraRelease", () => {
  function artifact(dir: string, filename: string, content: string): RemoraArtifact {
    const path = join(dir, filename)
    writeFileSync(path, content)
    const meta = classifyArtifact(filename)
    if (!meta) throw new Error(`unclassified test artifact ${filename}`)
    return { path, filename, ...meta }
  }

  it("creates a draft, uploads each artifact with checksum + size, then publishes", async () => {
    const dir = tempDir()
    const appImage = artifact(dir, "Panels_0.1.0_amd64.AppImage", "appimage-bytes")
    const apk = artifact(dir, "panels-0.1.0-android-arm64.apk", "apk-bytes")

    const calls: Array<{ url: string; method: string; auth: string | null; body?: unknown; bytes?: Buffer }> = []
    let uploadCounter = 0
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      const method = init?.method ?? "GET"
      if (method === "PUT") {
        calls.push({ url, method, auth: headers.get("authorization"), bytes: Buffer.from(init?.body as Uint8Array) })
        return new Response("", { status: 200 })
      }
      const raw = typeof init?.body === "string" ? init.body : undefined
      const body = raw ? JSON.parse(raw) : undefined
      calls.push({ url, method, auth: headers.get("authorization"), body })
      if (url.endsWith("/releases")) {
        return Response.json({ release: { id: 42, status: "draft" } })
      }
      if (url.endsWith("/uploads")) {
        uploadCounter += 1
        return Response.json({ upload_url: `https://upload.test/${uploadCounter}` })
      }
      if (url.endsWith("/releases/0.1.0/publish")) {
        return Response.json({ release: { id: 42, status: "published" } })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const result = await publishRemoraRelease({
      version: "0.1.0",
      notes: "Panels 0.1.0",
      baseUrl: "https://store.test/",
      publishKey: "rem_pub_test",
      artifacts: [appImage, apk],
      fetchImpl,
      log: () => {},
    })

    expect(result).toEqual({ version: "0.1.0", releaseId: 42, uploaded: 2, artifacts: 2 })
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://store.test/api/v1/publish/apps/panels/releases",
      "POST https://store.test/api/v1/publish/apps/panels/uploads",
      "PUT https://upload.test/1",
      "POST https://store.test/api/v1/publish/apps/panels/uploads",
      "PUT https://upload.test/2",
      "POST https://store.test/api/v1/publish/apps/panels/releases/0.1.0/publish",
    ])
    for (const call of calls.filter((c) => c.method !== "PUT")) {
      expect(call.auth).toBe("Bearer rem_pub_test")
    }
    expect(calls[0].body).toMatchObject({ version: "0.1.0", channel: "stable", notes: "Panels 0.1.0" })
    expect(calls[1].body).toMatchObject({
      version: "0.1.0",
      filename: "Panels_0.1.0_amd64.AppImage",
      platform: "linux",
      arch: "x86_64",
      kind: "appimage",
      component: "apps",
      expected_sha256: createHash("sha256").update("appimage-bytes").digest("hex"),
      expected_size: 14,
      publish: false,
    })
    expect(calls[3].body).toMatchObject({
      filename: "panels-0.1.0-android-arm64.apk",
      platform: "android",
      arch: "aarch64",
      kind: "apk",
      component: "apps",
      expected_size: 9,
    })
    expect(calls[2].bytes?.toString()).toBe("appimage-bytes")
    expect(calls[4].bytes?.toString()).toBe("apk-bytes")
  })

  it("refuses an already-published release and missing or duplicate artifacts", async () => {
    const dir = tempDir()
    const appImage = artifact(dir, "Panels_0.1.0_amd64.AppImage", "bytes")

    const alreadyPublished = (async () =>
      Response.json({ release: { id: 1, status: "published" } })) as unknown as typeof fetch
    await expect(
      publishRemoraRelease({ version: "0.1.0", publishKey: "k", artifacts: [appImage], fetchImpl: alreadyPublished }),
    ).rejects.toThrow("already published")

    await expect(
      publishRemoraRelease({
        version: "0.1.0",
        publishKey: "k",
        artifacts: [{ ...appImage, path: join(dir, "missing.AppImage") }],
        fetchImpl: alreadyPublished,
      }),
    ).rejects.toThrow("artifact not found")

    await expect(
      publishRemoraRelease({ version: "0.1.0", publishKey: "k", artifacts: [appImage, appImage], fetchImpl: alreadyPublished }),
    ).rejects.toThrow("duplicate artifact")
  })
})
