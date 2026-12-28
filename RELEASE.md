# Generic Panels — Release Guide

Generic Panels ships the same SvelteKit 5 frontend and Tauri 2 Rust backend across desktop and
Android variants. In-app updates and release publishing go through the public Remora app
`panels` on `https://myremora.bylazar.com`.

Version numbers live in the root `Cargo.toml` (`workspace.package.version`), `app/package.json`
and `app/src-tauri/tauri.conf.json`; keep them in sync (`bun run publish` does this for you).

## Keys and secrets (`~/panels-keys/`)

All Panels release secrets live outside git in `~/panels-keys/` (mode `700`, files mode `600`;
see `~/panels-keys/README.md` for the full record):

- `~/panels-keys/.remora-publish-key` — scoped Remora publish key (`rem_pub_…`) for `panels`.
  Override with `REMORA_PUBLISH_KEY`; override the store with `REMORA_URL`.
- `~/panels-keys/panels-release.keystore` — Android release keystore (alias `panels`, PKCS12).
- `~/panels-keys/.android-keystore-password` and `~/panels-keys/.android-key-password` — the
  keystore/key passwords used by `apksigner`.
- Override the key directory with `PANELS_KEYS_DIR`, the keystore with `PANELS_RELEASE_KEYSTORE`,
  and the alias with `PANELS_RELEASE_KEY_ALIAS`.

`panels` is public in Remora, so installed apps do not need an update key. For a private app,
write an update key to `~/panels-keys/.remora-update-key` or set `REMORA_UPDATE_KEY` at build
time; it is compiled into the app.

The legacy Tauri minisign key and `tauri-plugin-updater`/`tauri-plugin-process` are no longer
used. The unified `tauri-plugin-remora-updater` plugin verifies SHA-256 checksums from Remora on
every platform.

## Build and publish (`bun run publish`)

Prerequisites for local releases:

- `bun install`, Rust stable, and `gh auth login` (Cargo fetches the private
  `OpenSeabed/tauri-plugin-remora-updater` crate over git; `.cargo/config.toml` enables
  `git-fetch-with-cli`).
- Docker (the Windows NSIS installer is cross-built locally inside `docker/windows.Dockerfile`).
- Android SDK/NDK at `~/android-sdk` (or `$ANDROID_HOME`), JDK 17, and `unzip`.
- Linux Tauri build packages if building natively: `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`,
  `librsvg2-dev`, `patchelf`.

```bash
bun run publish                          # patch bump, build all targets, publish to Remora
bun run publish -- --no-bump             # publish current version (if not yet published)
bun run publish -- --version 0.2.0       # bump directly to an explicit version
bun run publish -- --dry-run             # build and print artifact plan without publishing
bun run publish -- --skip-linux --skip-windows --skip-android
bun run publish -- --skip-switch         # build Standard Android only
```

`bun run publish`:

1. Bumps the patch version in `Cargo.toml`, `app/package.json` and `app/src-tauri/tauri.conf.json`,
   runs `cargo update -p app --offline` to refresh `Cargo.lock`, and commits only those files
   (refuses to run if they are already dirty).
2. Builds the frontend once, then builds Linux `.deb`/`.rpm`/`.AppImage` (`scripts/build-linux.ts`),
   the Windows NSIS `.exe` (`scripts/build-windows.ts`) and both signed Android APKs
   (`scripts/build-android.ts`) into `dist/<version>/`.
3. Uploads every artifact to Remora as one immutable release: create draft → pre-signed upload
   per artifact with SHA-256 + size expectations → publish atomically.

Published releases are immutable on Remora. Bump the version before publishing again (or
unpublish first in the dashboard).

## Release artifacts

| Platform | Artifact | Remora metadata | Component |
| --- | --- | --- | --- |
| Linux desktop | `*.deb` | `linux/x86_64/deb` | `apps` |
| Linux desktop | `*.rpm` | `linux/x86_64/rpm` | `apps` |
| Linux desktop | `*.AppImage` | `linux/x86_64/appimage` | `apps` |
| Windows desktop | `*setup.exe` (NSIS) | `windows/x86_64/exe` | `apps` |
| Android Standard | `panels-<version>-android-arm64.apk` | `android/aarch64/apk` | `apps` |
| Android Switch | `panels-<version>-android-switch-arm64.apk` | `android/aarch64/apk` | `android-switch` |

## In-app updates

Configured statically in `app/src-tauri/tauri.conf.json`:

```json
"remora-updater": {
  "baseUrl": "https://myremora.bylazar.com",
  "slug": "panels",
  "component": "apps",
  "channel": "stable"
}
```

- `app/src-tauri/tauri.android.switch.json` overrides `component` to `android-switch`, so Switch
  builds (package `com.bylazar.panels`, feature `switch-input`) only update from Switch APKs.
- Standard Android (`com.bylazar.panels-android`) and desktop update from `component: "apps"`.
- `app/src-tauri/src/lib.rs` registers `tauri-plugin-remora-updater` with optional compile-time
  `REMORA_URL` / `REMORA_UPDATE_KEY` overrides (`option_env!`).
- `app/src-tauri/capabilities/default.json`, `default-standard.json` and
  `capability-templates/default-switch.json` grant `remora-updater:default`.
- Frontend bindings live in-tree at `app/src/lib/remoraUpdater.ts` (mirrors plugin `v0.2.0`
  commands) and are consumed by `app/src/lib/update.svelte.ts` (Settings → App updates).
- Windows: the plugin runs the verified NSIS installer and exits the app. Linux: it atomically
  replaces an AppImage/standalone binary and relaunches, or installs `.deb`/`.rpm` via
  `pkexec`/`xdg-open`. Android: `PackageInstaller` verifies package name, higher `versionCode`
  and the release signing certificate; the first install may ask for the "install unknown apps"
  permission, then retries are silent when Android permits.

## Pre-release checklist

1. Bump the version with `bun run publish` (or use `--version` when needed).
2. Run the local suites:
   ```bash
   bun run test:sdk
   bun run test:scripts
   bun run test:unit
   bun run test:rust
   bun run build
   bun run build:examples
   bun run test:e2e
   ```
3. Verify `app/build` is produced by `bun run build` (static SPA fallback).
4. Run `bun run publish -- --dry-run` first if you want to inspect the artifact classification
   without uploading.

## Android notes

- Both Android variants are built natively via `tauri android init` + `tauri android build --apk`
  and signed with `~/panels-keys/panels-release.keystore` using `zipalign` + `apksigner`.
- `app/src-tauri/gen/android` is gitignored and regenerated per variant (Standard vs Switch differ
  in application id and features); the Switch capability template is copied in only for the
  Switch build.
- Each release must raise the version: Tauri derives Android `versionCode` from semver
  (`major × 1_000_000 + minor × 1_000 + patch`), and installs reject a non-increasing code.
- The first release signed with the release key cannot update a debug-signed installation; those
  need a one-time uninstall and reinstall.
