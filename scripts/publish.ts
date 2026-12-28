/**
 * Bump the Panels version, build every platform, and publish one atomic release
 * to the public Remora app `panels` (`https://myremora.bylazar.com`).
 *
 * Usage:
 *   bun run publish                         # patch bump, build all, publish
 *   bun run publish -- --no-bump            # publish the current version (if not yet published)
 *   bun run publish -- --version 0.2.0      # bump directly to 0.2.0
 *   bun run publish -- --dry-run            # build and print the plan without publishing
 *   bun run publish -- --skip-linux --skip-windows --skip-switch
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { artifactForPath, publishRemoraRelease, type RemoraArtifact } from "./lib/remora"
import { ensureDir, flagValue, ROOT, run } from "./lib/shell"
import { bumpAndCommit, currentVersion } from "./lib/version"

interface Options {
  noBump: boolean
  version?: string
  notes?: string
  dryRun: boolean
  skipLinux: boolean
  skipWindows: boolean
  skipAndroid: boolean
  skipSwitch: boolean
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    noBump: false,
    dryRun: false,
    skipLinux: false,
    skipWindows: false,
    skipAndroid: false,
    skipSwitch: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--") continue
    switch (arg) {
      case "--no-bump":
        options.noBump = true
        break
      case "--version":
        options.version = flagValue(argv, ++i, arg)
        break
      case "--notes":
        options.notes = flagValue(argv, ++i, arg)
        break
      case "--dry-run":
        options.dryRun = true
        break
      case "--skip-linux":
        options.skipLinux = true
        break
      case "--skip-windows":
        options.skipWindows = true
        break
      case "--skip-android":
        options.skipAndroid = true
        break
      case "--skip-switch":
        options.skipSwitch = true
        break
      case "-h":
      case "--help":
        console.log(`Build and publish a Panels release to Remora.

  --no-bump          publish the current version without bumping
  --version <x.y.z>  bump directly to this semver version
  --notes <text>     release notes (default "Panels <version>")
  --dry-run          build and list artifacts without bumping or publishing
  --skip-linux       skip Linux desktop bundles
  --skip-windows     skip the Windows NSIS installer
  --skip-android     skip both Android variants
  --skip-switch      skip the Switch Android variant (build Standard only)`)
        process.exit(0)
      default:
        throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (options.noBump && options.version) throw new Error("--no-bump and --version cannot be combined")
  return options
}

function collectArtifacts(dir: string): RemoraArtifact[] {
  return readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isFile())
    .sort()
    .map((name) => artifactForPath(join(dir, name)))
    .filter((artifact): artifact is RemoraArtifact => Boolean(artifact))
}

async function main(): Promise<void> {
  const options = parseArgs(Bun.argv.slice(2))

  let version: string
  if (options.dryRun || options.noBump) {
    version = currentVersion(ROOT)
  } else {
    const bumped = await bumpAndCommit(ROOT, { next: options.version })
    version = bumped.version
    console.log(`app version: ${version} (was ${bumped.before})`)
  }

  const outDir = join(ROOT, "dist", version)
  rmSync(outDir, { recursive: true, force: true })
  ensureDir(outDir)

  console.log(`\nrelease ${version}`)
  console.log(`output:  ${outDir}`)

  // One web build feeds every platform build.
  await run(["bun", "run", "build"])

  if (!options.skipLinux) {
    await run(["bun", "run", "scripts/build-linux.ts", "--no-web", "--out", outDir])
  }
  if (!options.skipWindows) {
    await run(["bun", "run", "scripts/build-windows.ts", "--no-web", "--out", outDir])
  }
  if (!options.skipAndroid) {
    const args = ["bun", "run", "scripts/build-android.ts", "--no-web", "--out", outDir]
    if (options.skipSwitch) args.push("--variant", "standard")
    await run(args)
  }

  const artifacts = collectArtifacts(outDir)
  if (artifacts.length === 0) {
    throw new Error(`no publishable artifacts found in ${outDir}`)
  }

  console.log("\nartifacts to publish:")
  for (const artifact of artifacts) {
    console.log(
      `  ${artifact.filename}: ${artifact.platform}/${artifact.arch}/${artifact.kind}` +
        ` component=${artifact.component}`,
    )
  }

  if (options.dryRun) {
    console.log("\ndry run: skipping Remora upload")
    return
  }

  await publishRemoraRelease({
    version,
    notes: options.notes ?? `Panels ${version}`,
    artifacts,
  })
}

try {
  await main()
} catch (error) {
  console.error(`\npublish: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
