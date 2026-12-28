/**
 * Publish Panels release artifacts to the Remora store.
 *
 * Panels owns one public Remora app (`panels`) with two components:
 *   apps            Linux/Windows desktop installers and the Standard Android APK
 *   android-switch  Nintendo Switch Android APK (switch-input feature)
 *
 * Release uploads go through Remora's pre-signed upload flow: create/reuse a
 * draft release, request a single-use upload URL per artifact with size and
 * SHA-256 expectations, stream the file bytes to that URL, then publish the
 * release atomically once every upload has finished.
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"

export const REMORA_APP = "panels"
export const DEFAULT_REMORA_URL = "https://myremora.bylazar.com"

export type RemoraPlatform = "windows" | "android" | "linux" | "macos" | "web" | "docker"

export interface ArtifactMeta {
  platform: RemoraPlatform
  arch: string
  kind: string
  component: string
}

export interface RemoraArtifact extends ArtifactMeta {
  path: string
  filename?: string
}

export interface PublishRemoraOptions {
  version: string
  artifacts: RemoraArtifact[]
  channel?: string
  notes?: string
  baseUrl?: string
  slug?: string
  publishKey?: string
  fetchImpl?: typeof fetch
  log?: (line: string) => void
}

export interface PublishRemoraResult {
  version: string
  releaseId: number
  uploaded: number
  artifacts: number
}

function keyDir(env: NodeJS.ProcessEnv): string {
  return env.PANELS_KEYS_DIR?.trim() || join(homedir(), "panels-keys")
}

function readKeyFile(dir: string, name: string): string | undefined {
  const path = join(dir, name)
  if (!existsSync(path)) return undefined
  const value = readFileSync(path, "utf8").trim()
  return value || undefined
}

/** Base URL of the Remora server (env `REMORA_URL`, default production store). */
export function remoraUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.REMORA_URL?.trim() || DEFAULT_REMORA_URL).replace(/\/+$/, "")
}

/** Scoped Remora update key baked into private-app builds (env or key file). */
export function remoraUpdateKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.REMORA_UPDATE_KEY?.trim() || readKeyFile(keyDir(env), ".remora-update-key")
}

/** Scoped Remora publish key used by release scripts (env or key file). */
export function remoraPublishKey(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.REMORA_PUBLISH_KEY?.trim() || readKeyFile(keyDir(env), ".remora-publish-key")
  if (!key) {
    throw new Error(`REMORA_PUBLISH_KEY is required (set it or write ${join(keyDir(env), ".remora-publish-key")})`)
  }
  return key
}

/**
 * Classify a release filename into Remora artifact metadata.
 *
 * Returns `null` for files Remora should not receive (signatures, checksums,
 * unrecognised artifacts).
 */
export function classifyArtifact(name: string): ArtifactMeta | null {
  const file = basename(name)
  const lower = file.toLowerCase()

  if (lower.endsWith(".sig") || lower === "sha256sums" || lower.endsWith(".sha256")) {
    return null
  }

  if (lower.endsWith(".appimage")) {
    return { platform: "linux", arch: "x86_64", kind: "appimage", component: "apps" }
  }
  if (lower.endsWith(".deb")) {
    return { platform: "linux", arch: "x86_64", kind: "deb", component: "apps" }
  }
  if (lower.endsWith(".rpm")) {
    return { platform: "linux", arch: "x86_64", kind: "rpm", component: "apps" }
  }

  // Desktop Windows installers (Tauri bundles are versioned, e.g.
  // `Panels_0.1.0_x64-setup.exe` or `Panels_0.1.0_x64_en-US.msi`).
  if (lower.endsWith(".exe")) {
    return { platform: "windows", arch: "x86_64", kind: "exe", component: "apps" }
  }
  if (lower.endsWith(".msi")) {
    return { platform: "windows", arch: "x86_64", kind: "msi", component: "apps" }
  }

  // Android app: Standard and Switch ship as separate packages/components.
  if (lower.endsWith(".apk")) {
    const arch = lower.includes("x86_64") ? "x86_64" : lower.includes("armv7") ? "armv7" : "aarch64"
    const component = lower.includes("switch") ? "android-switch" : "apps"
    return { platform: "android", arch, kind: "apk", component }
  }

  return null
}

export function artifactForPath(path: string): RemoraArtifact | undefined {
  const filename = basename(path)
  const meta = classifyArtifact(filename)
  return meta ? { path, filename, ...meta } : undefined
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

interface RemoraResponse {
  [key: string]: unknown
}

async function api(url: string, key: string, fetchImpl: typeof fetch, init: RequestInit = {}): Promise<RemoraResponse> {
  const headers = new Headers(init.headers)
  headers.set("Authorization", `Bearer ${key}`)
  headers.set("Accept", "application/json")
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json")
  const response = await fetchImpl(url, { ...init, headers })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`Remora API ${init.method ?? "GET"} ${url} failed (${response.status}): ${text || response.statusText}`)
  }
  return text ? (JSON.parse(text) as RemoraResponse) : {}
}

/** Publish every artifact as one immutable Remora release. */
export async function publishRemoraRelease(options: PublishRemoraOptions): Promise<PublishRemoraResult> {
  const version = options.version.trim()
  if (!version) throw new Error("version is required")
  if (options.artifacts.length === 0) throw new Error("no artifacts to publish")

  const seen = new Set<string>()
  for (const artifact of options.artifacts) {
    if (!existsSync(artifact.path)) throw new Error(`artifact not found: ${artifact.path}`)
    const key = [
      artifact.filename ?? basename(artifact.path),
      artifact.platform,
      artifact.arch,
      artifact.kind,
      artifact.component,
    ].join("|")
    if (seen.has(key)) throw new Error(`duplicate artifact in release: ${key}`)
    seen.add(key)
  }

  const base = (options.baseUrl ?? remoraUrl()).replace(/\/+$/, "")
  const slug = options.slug ?? REMORA_APP
  const key = options.publishKey ?? remoraPublishKey()
  const fetchImpl = options.fetchImpl ?? fetch
  const log = options.log ?? ((line: string) => console.log(line))
  const channel = options.channel ?? "stable"
  const notes = options.notes ?? `Panels ${version}`
  const appUrl = `${base}/api/v1/publish/apps/${slug}`

  const created = await api(`${appUrl}/releases`, key, fetchImpl, {
    method: "POST",
    body: JSON.stringify({ version, channel, notes }),
  })
  const release = created.release as { id?: number; status?: string } | undefined
  if (!release?.id) {
    throw new Error(`Remora did not return a release for ${slug}@${version}`)
  }
  if (release.status === "published") {
    throw new Error(`release ${slug}@${version} is already published on Remora; bump the version first`)
  }

  let uploaded = 0
  for (const artifact of options.artifacts) {
    const filename = artifact.filename ?? basename(artifact.path)
    const bytes = readFileSync(artifact.path)
    const digest = createHash("sha256").update(bytes).digest("hex")
    log(
      `upload ${filename}: ${artifact.platform}/${artifact.arch}/${artifact.kind}` +
        ` component=${artifact.component} (${bytes.byteLength} bytes)`,
    )
    const ticket = await api(`${appUrl}/uploads`, key, fetchImpl, {
      method: "POST",
      body: JSON.stringify({
        version,
        channel,
        notes,
        filename,
        platform: artifact.platform,
        arch: artifact.arch,
        kind: artifact.kind,
        component: artifact.component,
        expected_sha256: digest,
        expected_size: bytes.byteLength,
        publish: false,
      }),
    })
    const uploadUrl = ticket.upload_url
    if (typeof uploadUrl !== "string" || !uploadUrl) {
      throw new Error(`Remora did not return an upload_url for ${filename}`)
    }
    const response = await fetchImpl(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
      },
      body: bytes,
    })
    if (!response.ok) {
      throw new Error(`upload ${filename} failed (${response.status}): ${await response.text()}`)
    }
    uploaded += 1
  }

  const published = await api(`${appUrl}/releases/${encodeURIComponent(version)}/publish`, key, fetchImpl, {
    method: "POST",
  })
  const released = published.release as { id?: number } | undefined
  log(`published ${slug}@${version} to ${base} (${uploaded} artifact(s))`)
  return {
    version,
    releaseId: released?.id ?? release.id,
    uploaded,
    artifacts: options.artifacts.length,
  }
}
