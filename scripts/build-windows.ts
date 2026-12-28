/**
 * Build the Windows desktop NSIS installer inside Docker.
 *
 * Usage:
 *   bun run scripts/build-windows.ts             # build web + installer
 *   bun run scripts/build-windows.ts --no-web    # reuse the existing web build
 *   bun run scripts/build-windows.ts --out dist/windows
 */
import { copyFileSync, existsSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { bundleDirs, bundleFiles } from "./lib/bundles"
import { remoraUpdateKey, remoraUrl } from "./lib/remora"
import { ensureDir, expandHome, flagValue, ROOT, run } from "./lib/shell"
import { buildWindowsImage, runInWindowsImage, WINDOWS_TARGET } from "./lib/windows-docker"

const APP_DIR = join(ROOT, "app")

interface Options {
  out: string
  web: boolean
}

function parseArgs(argv: string[]): Options {
  const options: Options = { out: join(ROOT, "dist", "windows"), web: true }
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
        console.log(`Build the Windows NSIS installer.

  --out <dir>   where to copy the installer (default dist/windows)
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
  const containerEnv: Record<string, string> = { REMORA_URL: remoraUrl() }
  if (updateKey) containerEnv.REMORA_UPDATE_KEY = updateKey

  await buildWindowsImage()

  // Start from a clean bundle directory so a failed build cannot ship an old installer.
  for (const dir of bundleDirs(ROOT, WINDOWS_TARGET, "nsis")) {
    rmSync(dir, { recursive: true, force: true })
  }

  await runInWindowsImage(
    [
      "cargo",
      "tauri",
      "build",
      "--target",
      WINDOWS_TARGET,
      "--bundles",
      "nsis",
      "--config",
      JSON.stringify({ build: { beforeBuildCommand: "" } }),
    ],
    { workdir: "/src/app", env: containerEnv },
  )

  const installers = bundleFiles(ROOT, WINDOWS_TARGET, "nsis", [".exe"])
  if (installers.length === 0) {
    throw new Error("no NSIS installer found after build")
  }

  ensureDir(options.out)
  for (const installer of installers) {
    // Product name is Panels, but release files are lowercase.
    const destination = join(options.out, basename(installer).toLowerCase())
    copyFileSync(installer, destination)
    const size = (statSync(destination).size / 1024 / 1024).toFixed(1)
    console.log(`\n${destination} (${size} MiB)`)
  }
}

try {
  await main()
} catch (error) {
  console.error(`\nwindows: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
