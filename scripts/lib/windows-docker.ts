/**
 * Cross-compile for Windows inside `docker/windows.Dockerfile`.
 *
 * The desktop app is compiled for `x86_64-pc-windows-gnu` with mingw-w64 and
 * packaged as an NSIS installer by Tauri, which runs natively on Linux. The web
 * frontend is built on the host first; this image only compiles Rust and bundles.
 */
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, relative } from "node:path"
import { capture, ensureDir, ROOT, run } from "./shell"

export const WINDOWS_IMAGE = "panels-windows:local"
/** Rust target of every cross-built Windows binary (mingw-w64). */
export const WINDOWS_TARGET = "x86_64-pc-windows-gnu"

const DOCKER_CONTEXT = join(ROOT, "docker")
export const WINDOWS_IMAGE_HASH_LABEL = "panels.context-hash"

/** Hash every file in the Docker build context, so a Dockerfile/script edit rebuilds the image. */
export function hashDockerContext(contextDir: string = DOCKER_CONTEXT): string {
  const hash = createHash("sha256")
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(path)
      } else if (entry.isFile()) {
        hash.update(relative(contextDir, path))
        hash.update("\0")
        hash.update(readFileSync(path))
        hash.update("\0")
      }
    }
  }
  visit(contextDir)
  return hash.digest("hex")
}

/** The label value recorded on the image when it was built. */
export function windowsImageLabel(hash: string): string {
  return `${WINDOWS_IMAGE_HASH_LABEL}=${hash}`
}

/** True when `docker image inspect` reported the same context hash. */
export function windowsImageCurrent(inspected: string, hash: string): boolean {
  return inspected.trim() === hash
}

let imageBuild: Promise<void> | undefined

async function ensureWindowsImage(): Promise<void> {
  const hash = hashDockerContext()
  const current = await capture([
    "docker",
    "image",
    "inspect",
    "--format",
    `{{index .Config.Labels "${WINDOWS_IMAGE_HASH_LABEL}"}}`,
    WINDOWS_IMAGE,
  ])
  if (windowsImageCurrent(current, hash)) {
    console.log(`windows image ${WINDOWS_IMAGE} is up to date`)
    return
  }
  await run([
    "docker",
    "build",
    "-f",
    join(DOCKER_CONTEXT, "windows.Dockerfile"),
    "--label",
    windowsImageLabel(hash),
    "-t",
    WINDOWS_IMAGE,
    DOCKER_CONTEXT,
  ])
}

/**
 * Build (or refresh) the cross-compile image. Skips `docker build` when the
 * existing image was built from the same context, and memoizes within the
 * process so concurrent callers share one build.
 */
export function buildWindowsImage(): Promise<void> {
  if (!imageBuild) {
    imageBuild = ensureWindowsImage().catch((error) => {
      imageBuild = undefined
      throw error
    })
  }
  return imageBuild
}

/** Resolve a GitHub token for private Cargo git dependencies. */
export function githubToken(): string | undefined {
  const fromEnv = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()
  if (fromEnv) return fromEnv
  const result = spawnSync("gh", ["auth", "token"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (result.status === 0) {
    const token = result.stdout.trim()
    if (token) return token
  }
  return undefined
}

export interface WindowsRunOptions {
  /** Working directory inside the container; defaults to the repo root. */
  workdir?: string
  env?: Record<string, string>
  /** Extra bind mounts as `host:container` pairs. */
  mounts?: string[]
}

/**
 * Run `command` in the Windows image with the repo mounted at `/src`.
 *
 * The container runs as the invoking user, with writable cargo and home caches,
 * so the repo and `target/` stay owned by them. Environment values and git
 * credentials are passed through 0600 temp files instead of `-e`/process args.
 */
export async function runInWindowsImage(command: string[], options: WindowsRunOptions = {}): Promise<void> {
  const cache = join(homedir(), ".cache", "panels", "windows")
  const cargoCache = join(cache, "cargo")
  const homeCache = join(cache, "home")
  ensureDir(cargoCache)
  ensureDir(homeCache)

  const tempDir = mkdtempSync(join(tmpdir(), "panels-windows-"))
  try {
    const containerEnv: Record<string, string> = { ...options.env }
    const extraMounts: string[] = []

    // Cargo fetches the private tauri-plugin-remora-updater crate over git.
    // Put the token rewrite in a transient global git config mounted read-only.
    const token = githubToken()
    if (token) {
      const gitconfig = join(tempDir, "gitconfig")
      writeFileSync(
        gitconfig,
        [
          `[url "https://x-access-token:${token}@github.com/"]`,
          "\tinsteadOf = https://github.com/",
          "[net]",
          "\tgit-fetch-with-cli = true",
          "",
        ].join("\n"),
        { mode: 0o600 },
      )
      extraMounts.push("-v", `${gitconfig}:/run/panels-gitconfig:ro`)
      containerEnv.GIT_CONFIG_GLOBAL = "/run/panels-gitconfig"
      containerEnv.CARGO_NET_GIT_FETCH_WITH_CLI = "true"
      containerEnv.GIT_TERMINAL_PROMPT = "0"
    }

    const envFile = join(tempDir, "docker.env")
    const envLines = Object.entries(containerEnv).map(([key, value]) => {
      if (value.includes("\n")) throw new Error(`environment value for ${key} contains a newline`)
      return `${key}=${value}`
    })
    const envArgs = envLines.length > 0 ? ["--env-file", envFile] : []
    if (envLines.length > 0) {
      writeFileSync(envFile, `${envLines.join("\n")}\n`, { mode: 0o600 })
    }

    const mounts = (options.mounts ?? []).flatMap((mount) => ["-v", mount])
    await run([
      "docker",
      "run",
      "--rm",
      "--user",
      `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      "-v",
      `${ROOT}:/src`,
      "-v",
      `${cargoCache}:/cargo`,
      "-v",
      `${homeCache}:/home/builder`,
      ...extraMounts,
      ...mounts,
      "-w",
      options.workdir ?? "/src",
      ...envArgs,
      WINDOWS_IMAGE,
      ...command,
    ])
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
