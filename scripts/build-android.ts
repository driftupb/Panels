/**
 * Build the Android APK (release, signed with the Panels release keystore).
 *
 * Two variants share the app source but ship as separate packages/components:
 *   standard  com.bylazar.panels-android  component `apps`
 *   switch    com.bylazar.panels          component `android-switch`, switch-input feature
 *
 * Usage:
 *   bun run scripts/build-android.ts                       # build web + both variants
 *   bun run scripts/build-android.ts --variant standard    # only Standard
 *   bun run scripts/build-android.ts --variant switch      # only Switch
 *   bun run scripts/build-android.ts --no-web              # reuse the existing web build
 *   bun run scripts/build-android.ts --out dist/android
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { remoraUpdateKey, remoraUrl } from "./lib/remora"
import { capture, ensureDir, expandHome, flagValue, ROOT, run } from "./lib/shell"
import { currentVersion } from "./lib/version"

const APP_DIR = join(ROOT, "app")
const GEN = join(APP_DIR, "src-tauri", "gen", "android")
const APK_ROOT = join(GEN, "app", "build", "outputs", "apk")
const ICON_RESOURCES = join(APP_DIR, "src-tauri", "icons", "android")
const CAPABILITIES = join(APP_DIR, "src-tauri", "capabilities")
const CAPABILITY_TEMPLATES = join(APP_DIR, "src-tauri", "capability-templates")
const NDK_VERSION = "27.2.12479018"

const TARGETS = { aarch64: "arm64-v8a", x86_64: "x86_64" } as const
type Target = keyof typeof TARGETS
type Variant = "standard" | "switch"

const VARIANTS: Record<
  Variant,
  {
    config: string
    features: string[]
    outputSuffix: string
    capability?: { template: string; target: string }
  }
> = {
  standard: {
    config: "src-tauri/tauri.android.standard.json",
    features: [],
    outputSuffix: "android",
  },
  switch: {
    config: "src-tauri/tauri.android.switch.json",
    features: ["switch-input"],
    outputSuffix: "android-switch",
    capability: { template: "default-switch.json", target: "default-switch.json" },
  },
}

interface Options {
  out: string
  web: boolean
  variant: Variant | "all"
  target: Target
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    out: join(ROOT, "dist", "android"),
    web: true,
    variant: "all",
    target: "aarch64",
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case "--out":
        options.out = resolve(expandHome(flagValue(argv, ++i, arg), homedir()))
        break
      case "--no-web":
        options.web = false
        break
      case "--variant": {
        const variant = flagValue(argv, ++i, arg)
        if (variant !== "standard" && variant !== "switch" && variant !== "all") {
          throw new Error("--variant must be standard, switch or all")
        }
        options.variant = variant
        break
      }
      case "--target": {
        const target = flagValue(argv, ++i, arg)
        if (!(target in TARGETS)) throw new Error(`--target must be one of ${Object.keys(TARGETS).join(", ")}`)
        options.target = target as Target
        break
      }
      case "-h":
      case "--help":
        console.log(`Build the Android APK.

  --variant <v>  standard, switch, or all (default: all)
  --out <dir>    where to copy the APKs (default dist/android)
  --no-web       reuse the existing web build instead of rebuilding it
  --target <t>   aarch64 (default, phones) or x86_64 (emulator)`)
        process.exit(0)
      default:
        throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

function tauriBin(): string {
  const bin = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tauri.cmd" : "tauri")
  if (!existsSync(bin)) throw new Error(`Tauri CLI missing at ${bin}; run bun install`)
  return bin
}

/** The Android SDK root. Prefer the user-owned `~/android-sdk`, then `$ANDROID_HOME`. */
function androidHome(): string {
  const local = join(homedir(), "android-sdk")
  if (existsSync(join(local, "platforms"))) return local
  const fromEnv = process.env.ANDROID_HOME
  if (fromEnv && existsSync(join(fromEnv, "platforms"))) return fromEnv
  return local
}

function sdkManager(home: string): string | null {
  const candidates = [
    join(home, "cmdline-tools", "latest", "bin", "sdkmanager"),
    "/opt/android-sdk/cmdline-tools/latest/bin/sdkmanager",
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Make sure the SDK has the NDK and build-tools the generated project needs. */
async function ensureSdk(home: string): Promise<void> {
  const ndk = join(home, "ndk", NDK_VERSION)
  if (existsSync(ndk)) return

  const manager = sdkManager(home)
  if (manager) {
    console.log(`installing Android SDK NDK ${NDK_VERSION} + build-tools`)
    const proc = Bun.spawn([manager, `--sdk_root=${home}`, `ndk;${NDK_VERSION}`, "build-tools;36.0.0"], {
      stdin: "pipe",
      stdout: "inherit",
      stderr: "inherit",
    })
    proc.stdin.write("y\n".repeat(20))
    proc.stdin.end()
    if ((await proc.exited) !== 0) throw new Error("sdkmanager failed")
  }

  if (!existsSync(ndk)) {
    const systemNdk = join("/opt/android-sdk", "ndk", NDK_VERSION)
    if (!existsSync(systemNdk)) {
      throw new Error(`NDK ${NDK_VERSION} not found in ${home}/ndk or /opt/android-sdk/ndk`)
    }
    symlinkSync(systemNdk, ndk)
  }
}

/** `JAVA_HOME` from the `java` on PATH. */
async function javaHome(): Promise<string> {
  if (process.env.JAVA_HOME && existsSync(process.env.JAVA_HOME)) return process.env.JAVA_HOME
  for (const java of ["/usr/bin/java", join("/usr/lib/jvm/java-17-openjdk-amd64/bin/java")]) {
    const resolved = await capture(["readlink", "-f", java])
    const match = resolved.match(/^(.*)\/bin\/java$/)
    if (match) return match[1]
  }
  throw new Error("could not locate JAVA_HOME")
}

/** Where the release signing keys live. Kept out of the repo; see `~/panels-keys/README.md`. */
function keyDir(): string {
  return process.env.PANELS_KEYS_DIR?.trim() || join(homedir(), "panels-keys")
}

/**
 * The release keystore and its passwords. Installed apps only accept updates
 * signed with the key they were installed with, so release builds never fall
 * back to the debug key.
 */
function releaseSigning(): { keystore: string; alias: string; storePass: string; keyPass: string } {
  const dir = keyDir()
  const keystore = process.env.PANELS_RELEASE_KEYSTORE ?? join(dir, "panels-release.keystore")
  const storePassFile = join(dir, ".android-keystore-password")
  const keyPassFile = join(dir, ".android-key-password")
  if (!existsSync(keystore)) throw new Error(`release keystore not found: ${keystore}`)
  if (!existsSync(storePassFile) || !existsSync(keyPassFile)) {
    throw new Error(`release keystore passwords not found in ${dir}`)
  }
  return {
    keystore,
    alias: process.env.PANELS_RELEASE_KEY_ALIAS ?? "panels",
    storePass: readFileSync(storePassFile, "utf8").trim(),
    keyPass: readFileSync(keyPassFile, "utf8").trim(),
  }
}

function buildTools(home: string): string {
  const root = join(home, "build-tools")
  const dirs = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    : []
  for (const version of dirs) {
    const dir = join(root, version)
    if (existsSync(join(dir, "apksigner")) && existsSync(join(dir, "zipalign"))) return dir
  }
  throw new Error(`zipalign/apksigner not found under ${root}`)
}

/** Sign the unsigned release APK Gradle produced with the Panels release key. */
async function signRelease(home: string, unsigned: string, signed: string): Promise<void> {
  const tools = buildTools(home)
  const key = releaseSigning()
  const aligned = `${unsigned}.aligned`
  await run([join(tools, "zipalign"), "-f", "-p", "4", unsigned, aligned])
  try {
    await run(
      [
        join(tools, "apksigner"),
        "sign",
        "--ks",
        key.keystore,
        "--ks-pass",
        "env:PANELS_KS_PASS",
        "--ks-key-alias",
        key.alias,
        "--key-pass",
        "env:PANELS_KEY_PASS",
        "--out",
        signed,
        aligned,
      ],
      { env: { PANELS_KS_PASS: key.storePass, PANELS_KEY_PASS: key.keyPass } },
    )
  } finally {
    rmSync(aligned, { force: true })
  }
  await run([join(tools, "apksigner"), "verify", "--verbose", "--print-certs", signed])
}

function builtApk(): string {
  const dir = join(APK_ROOT, "universal", "release")
  const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".apk")) : []
  if (names.length === 0) throw new Error(`expected an APK in ${dir}, found none`)
  // Prefer a signed build if Gradle produced one; otherwise sign the unsigned output.
  names.sort((a, b) => Number(a.endsWith("-unsigned.apk")) - Number(b.endsWith("-unsigned.apk")) || a.localeCompare(b))
  return join(dir, names[0])
}

/** Copy a file only when its bytes differ, so Gradle inputs stay unchanged. */
function copyIfChanged(source: string, destination: string): void {
  const next = readFileSync(source)
  if (existsSync(destination) && statSync(destination).isFile() && readFileSync(destination).equals(next)) return
  ensureDir(dirname(destination))
  copyFileSync(source, destination)
}

/** Copy the adaptive launcher icon resources into the generated project. */
function syncIconResources(): void {
  const res = join(GEN, "app", "src", "main", "res")
  if (!existsSync(ICON_RESOURCES)) return
  for (const entry of readdirSync(ICON_RESOURCES)) {
    if (!entry.startsWith("mipmap-")) continue
    const sourceDir = join(ICON_RESOURCES, entry)
    for (const file of readdirSync(sourceDir)) {
      copyIfChanged(join(sourceDir, file), join(res, entry, file))
    }
  }
}

/**
 * Panels talks to robots over plain HTTP/WebSocket on the LAN, and Remora may be
 * self-hosted with a user-installed CA. Tauri's default Android template blocks
 * cleartext traffic in release builds, so apply a network security config that
 * permits cleartext and trusts system + user certificates.
 */
function syncAndroidNetworkConfig(): void {
  const resXml = join(GEN, "app", "src", "main", "res", "xml")
  ensureDir(resXml)
  writeFileSync(
    join(resXml, "network_security_config.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<!-- Panels connects to robots over plain HTTP/WebSocket on the LAN. Allow
     cleartext for local robot addresses while keeping HTTPS certificate checks. -->
<network-security-config>
    <base-config cleartextTrafficPermitted="true">
        <trust-anchors>
            <certificates src="system" />
            <certificates src="user" />
        </trust-anchors>
    </base-config>
</network-security-config>
`,
  )

  const manifestPath = join(GEN, "app", "src", "main", "AndroidManifest.xml")
  if (existsSync(manifestPath)) {
    let manifest = readFileSync(manifestPath, "utf8")
    if (!manifest.includes("android:networkSecurityConfig")) {
      manifest = manifest.replace(
        /(\s+android:usesCleartextTraffic="\$\{usesCleartextTraffic\}")/,
        '$1\n        android:networkSecurityConfig="@xml/network_security_config"',
      )
    }
    writeFileSync(manifestPath, manifest)
  }

  const gradlePath = join(GEN, "app", "build.gradle.kts")
  if (existsSync(gradlePath)) {
    let gradle = readFileSync(gradlePath, "utf8")
    if (gradle.includes('manifestPlaceholders["usesCleartextTraffic"] = "false"')) {
      gradle = gradle.replace(
        'manifestPlaceholders["usesCleartextTraffic"] = "false"',
        'manifestPlaceholders["usesCleartextTraffic"] = "true"',
      )
      writeFileSync(gradlePath, gradle)
    }
  }
}

/** The APK must carry the native library for the ABI it was built for. */
async function assertAbi(apk: string, target: Target): Promise<void> {
  const listing = await capture(["unzip", "-l", apk])
  if (!listing.includes(`lib/${TARGETS[target]}/`)) throw new Error(`${apk} has no ${TARGETS[target]} library`)
}

/** Ensure gen/android was generated for this variant's identifier/config. */
async function ensureAndroidProject(variant: Variant, env: Record<string, string>): Promise<void> {
  const marker = join(GEN, ".panels-variant")
  const markerValue = `${variant}:${currentVersion(ROOT)}`
  const current = existsSync(marker) ? readFileSync(marker, "utf8").trim() : ""
  if (existsSync(GEN) && current === markerValue) return

  rmSync(GEN, { recursive: true, force: true })
  const config = join(APP_DIR, VARIANTS[variant].config)
  await run([tauriBin(), "android", "init", "--ci", "--skip-targets-install", "--config", config], {
    cwd: APP_DIR,
    env,
  })
  writeFileSync(marker, `${markerValue}\n`)
}

async function buildVariant(
  variant: Variant,
  options: Options,
  home: string,
  baseEnv: Record<string, string>,
): Promise<void> {
  const spec = VARIANTS[variant]
  const env: Record<string, string> = {
    ...baseEnv,
    ANDROID_HOME: home,
    ANDROID_SDK_ROOT: home,
    NDK_HOME: join(home, "ndk", NDK_VERSION),
    JAVA_HOME: await javaHome(),
  }

  await ensureAndroidProject(variant, env)
  syncIconResources()
  syncAndroidNetworkConfig()
  // Outputs from earlier builds (other variants, debug) must not be mistaken for this one.
  rmSync(APK_ROOT, { recursive: true, force: true })

  let capabilityPath: string | undefined
  let capabilityBackup: string | undefined
  if (spec.capability) {
    capabilityPath = join(CAPABILITIES, spec.capability.target)
    if (existsSync(capabilityPath)) {
      capabilityBackup = readFileSync(capabilityPath, "utf8")
    } else {
      copyFileSync(join(CAPABILITY_TEMPLATES, spec.capability.template), capabilityPath)
    }
  }

  try {
    await run(
      [
        tauriBin(),
        "android",
        "build",
        "--apk",
        "--target",
        options.target,
        "--ci",
        "--config",
        join(APP_DIR, spec.config),
        ...(spec.features.length ? ["--features", ...spec.features] : []),
        "--config",
        JSON.stringify({ build: { beforeBuildCommand: "" } }),
      ],
      { cwd: APP_DIR, env },
    )
  } finally {
    if (spec.capability && capabilityPath) {
      if (capabilityBackup !== undefined) {
        writeFileSync(capabilityPath, capabilityBackup, { mode: 0o600 })
      } else {
        rmSync(capabilityPath, { force: true })
      }
    }
  }

  const built = builtApk()
  const version = currentVersion(ROOT)
  const suffix = options.target === "aarch64" ? "arm64" : options.target
  ensureDir(options.out)
  const destination = join(options.out, `panels-${version}-${spec.outputSuffix}-${suffix}.apk`)
  await signRelease(home, built, destination)
  chmodSync(destination, 0o644)
  await assertAbi(destination, options.target)
  const size = (statSync(destination).size / 1024 / 1024).toFixed(1)
  console.log(`\n${destination} (${size} MiB)`)
}

async function main(): Promise<void> {
  const options = parseArgs(Bun.argv.slice(2))

  if (options.web) {
    await run(["bun", "run", "build"])
  }
  if (!existsSync(join(APP_DIR, "build", "index.html"))) {
    throw new Error("app/build is missing; run without --no-web first")
  }

  const home = androidHome()
  console.log(`Android SDK: ${home}`)
  await ensureSdk(home)

  const updateKey = remoraUpdateKey()
  const baseEnv: Record<string, string> = { REMORA_URL: remoraUrl() }
  if (updateKey) baseEnv.REMORA_UPDATE_KEY = updateKey

  const variants: Variant[] =
    options.variant === "all" ? ["standard", "switch"] : [options.variant]
  for (const variant of variants) {
    console.log(`\nandroid ${variant} (${options.target})`)
    await buildVariant(variant, options, home, baseEnv)
  }
}

try {
  await main()
} catch (error) {
  console.error(`\nandroid: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
