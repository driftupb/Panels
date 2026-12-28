/**
 * Version helpers for the desktop/Android app.
 *
 * `Cargo.toml` (`[workspace.package].version`) is canonical. `app/package.json`
 * and `app/src-tauri/tauri.conf.json` must carry the same version, and
 * `Cargo.lock` is refreshed so the deployed build and the Remora release version
 * match a commit.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { capture, run } from "./shell"

export const VERSION_FILES = {
  cargo: "Cargo.toml",
  packageJson: "app/package.json",
  tauriConf: "app/src-tauri/tauri.conf.json",
  cargoLock: "Cargo.lock",
} as const

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/

export function bumpPatch(version: string): string {
  const match = version.match(SEMVER)
  if (!match) throw new Error(`app version must be plain semver, found "${version}"`)
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
}

export function isSemver(version: string): boolean {
  return SEMVER.test(version)
}

/** Read `[workspace.package].version` from a root Cargo.toml string. */
export function parseWorkspaceVersion(cargoToml: string): string {
  const section = cargoToml.match(/^\[workspace\.package\][\s\S]*?(?=^\[|(?![\s\S]))/m)
  const version = section?.[0].match(/^version\s*=\s*"([^"]+)"/m)?.[1]
  if (!version) throw new Error("Cargo.toml has no [workspace.package] version")
  return version
}

/** Replace `[workspace.package].version`, keeping the rest of Cargo.toml intact. */
export function setWorkspaceVersion(cargoToml: string, next: string): string {
  const section = cargoToml.match(/^\[workspace\.package\][\s\S]*?(?=^\[|(?![\s\S]))/m)
  if (!section) throw new Error("Cargo.toml has no [workspace.package] table")
  const updated = section[0].replace(/^version\s*=\s*"[^"]+"/m, `version = "${next}"`)
  return cargoToml.replace(section[0], updated)
}

/** Replace the top-level `"version"` field in a JSON document, keeping formatting. */
export function setJsonVersion(jsonText: string, next: string): string {
  const before = JSON.parse(jsonText) as { version?: string }
  if (!before.version) throw new Error("JSON document has no version field")
  const updated = jsonText.replace(/^(\s*"version"\s*:\s*)"[^"]*"/m, `$1"${next}"`)
  const after = JSON.parse(updated) as { version?: string }
  if (after.version !== next) throw new Error("could not update JSON version field")
  return updated
}

export function currentVersion(root: string): string {
  return parseWorkspaceVersion(readFileSync(join(root, VERSION_FILES.cargo), "utf8"))
}

function commitMessage(next: string): string {
  return [
    `chore: bump app version to ${next}`,
    "",
    "🤖 Generated with [AGNTIK](https://agntik.bylazar.com)",
    "",
    "Co-Authored-By: AGNTIK <agntik@bylazar.com>",
  ].join("\n")
}

export interface BumpOptions {
  /** Commit the version files after bumping (default true). */
  commit?: boolean
  /** An explicit next version instead of a patch bump. */
  next?: string
}

/**
 * Bump (or set) the app version across the version files, refresh Cargo.lock,
 * and optionally commit exactly those files. Refuses to run when version files
 * have uncommitted changes so the commit only contains this bump.
 */
export async function bumpAndCommit(root: string, options: BumpOptions = {}): Promise<{ before: string; version: string }> {
  const before = currentVersion(root)
  const next = options.next ?? bumpPatch(before)
  if (!isSemver(next)) throw new Error(`version must be plain semver, found "${next}"`)

  const paths = [VERSION_FILES.cargo, VERSION_FILES.packageJson, VERSION_FILES.tauriConf]
  const dirtyPaths = [...paths, VERSION_FILES.cargoLock]
  const dirty = await capture(["git", "status", "--porcelain", "--", ...dirtyPaths], { cwd: root })
  if (dirty) throw new Error(`version files have uncommitted changes:\n${dirty}\ncommit or stash them first`)

  const cargoPath = join(root, VERSION_FILES.cargo)
  writeFileSync(cargoPath, setWorkspaceVersion(readFileSync(cargoPath, "utf8"), next))

  for (const file of [VERSION_FILES.packageJson, VERSION_FILES.tauriConf]) {
    const path = join(root, file)
    writeFileSync(path, setJsonVersion(readFileSync(path, "utf8"), next))
  }

  await run(["cargo", "update", "-p", "app", "--manifest-path", cargoPath, "--offline"], { cwd: root })

  if (options.commit !== false) {
    await run(["git", "commit", "--only", "-m", commitMessage(next), "--", ...paths, VERSION_FILES.cargoLock], {
      cwd: root,
    })
  }
  return { before, version: next }
}
