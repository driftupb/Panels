/**
 * Build the Linux desktop bundles (`.deb`, `.rpm`, `.AppImage`).
 *
 * Usage:
 *   bun run scripts/build-linux.ts             # build web + bundles
 *   bun run scripts/build-linux.ts --no-web    # reuse the existing web build
 *   bun run scripts/build-linux.ts --out dist/linux
 */
import { copyFileSync, existsSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { bundleDirs, bundleFiles } from "./lib/bundles"
import { remoraUpdateKey, remoraUrl } from "./lib/remora"
import { ensureDir, expandHome, flagValue, ROOT, run } from "./lib/shell"

const APP_DIR = join(ROOT, "app")

interface Options {
  out: string
  web: boolean
}

function parseArgs(argv: string[]): Options {
  const options: Options = { out: join(ROOT, "dist", "linux"), web: true }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case "--out":
        options.out = resolve(expandHome(flagValue(argv, ++i, arg), homedir()))
        break
      case "--no-web":
        options.web = false
        break
      case "-h":
      case "--help":
        console.log(`Build the Linux desktop bundles.

  --out <dir>   where to copy the bundles (default dist/linux)
  --no-web      reuse the existing web build instead of rebuilding it`)
        process.exit(0)
      default:
        throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

async function main(): Promise<void> {
  const options = parseArgs(Bun.argv.slice(2))

  if (options.web) {
    await run(["bun", "run", "build"])
  }
  if (!existsSync(join(APP_DIR, "build", "index.html"))) {
    throw new Error("app/build is missing; run without --no-web first")
  }

  const updateKey = remoraUpdateKey()
  const env: Record<string, string> = { REMORA_URL: remoraUrl() }
  if (updateKey) env.REMORA_UPDATE_KEY = updateKey

  // Start from a clean bundle directory so a failed build cannot ship an old installer.
  for (const kind of ["deb", "rpm", "appimage"]) {
    for (const dir of bundleDirs(ROOT, undefined, kind)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  await run(
    [
      "bun",
      "run",
      "tauri",
      "build",
      "--bundles",
      "deb,rpm,appimage",
      "--config",
      JSON.stringify({ build: { beforeBuildCommand: "" } }),
    ],
    { cwd: APP_DIR, env },
  )

  ensureDir(options.out)
  let copied = 0
  for (const [kind, extensions] of [
    ["deb", [".deb"]],
    ["rpm", [".rpm"]],
    ["appimage", [".AppImage"]],
  ] as const) {
    for (const file of bundleFiles(ROOT, undefined, kind, [...extensions])) {
      const destination = join(options.out, basename(file))
      copyFileSync(file, destination)
      const size = (statSync(destination).size / 1024 / 1024).toFixed(1)
      console.log(`\n${destination} (${size} MiB)`)
      copied += 1
    }
  }
  if (copied === 0) throw new Error("no Linux bundles found after build")
}

try {
  await main()
} catch (error) {
  console.error(`\nlinux: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
