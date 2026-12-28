/**
 * Small process helpers shared by the build/publish scripts.
 *
 * Every script runs from the repo root and fails loudly: a non-zero exit throws
 * with the command that failed, so a broken step never leaves a stale artifact.
 */
import { mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"

/** Absolute path to the repository root. */
export const ROOT = fileURLToPath(new URL("../..", import.meta.url))

export interface RunOptions {
  /** Extra environment variables, merged over `process.env`. */
  env?: Record<string, string>
  /** Working directory; defaults to the repo root. */
  cwd?: string
}

/** Run a command, inheriting stdio, and throw on a non-zero exit. */
export async function run(command: string[], options: RunOptions = {}): Promise<void> {
  console.log(`\n> ${command.join(" ")}`)
  const proc = Bun.spawn(command, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...options.env },
    stdout: "inherit",
    stderr: "inherit",
  })
  const code = await proc.exited
  if (code !== 0) throw new Error(`${command.join(" ")} exited with code ${code}`)
}

/** Run a command and return trimmed stdout; empty string on failure. */
export async function capture(command: string[], options: RunOptions = {}): Promise<string> {
  const proc = Bun.spawn(command, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const code = await proc.exited
  if (code !== 0) return ""
  return (await new Response(proc.stdout).text()).trim()
}

/** `mkdir -p`. */
export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true })
}

/** Read `--flag value` pairs, rejecting a missing value. */
export function flagValue(argv: string[], index: number, flag: string): string {
  const value = argv[index]
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`)
  return value
}

/** Expand a leading `~/` against `$HOME`. */
export function expandHome(path: string, home: string): string {
  return path.startsWith("~/") ? `${home}/${path.slice(2)}` : path
}
