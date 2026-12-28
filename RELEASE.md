# Generic Panels — Release Guide

Generic Panels ships the same SvelteKit 5 frontend and Tauri 2 Rust backend across desktop and
Android variants. Version numbers live in the root `Cargo.toml` (`workspace.package.version`) and
`app/src-tauri/tauri.conf.json`; keep them in sync (plus `app/package.json` for metadata).

## Pre-release checklist

1. Update the version in `Cargo.toml`, `app/src-tauri/tauri.conf.json`, `app/package.json`.
2. Run the local suites:
   ```bash
   bun run test:sdk
   bun run test:unit
   bun run test:rust
   bun run build
   bun run build:examples
   bun run test:e2e
   ```
3. Verify `app/build` is produced by `bun run build` (static SPA fallback).
4. For updater-enabled builds, publish artifacts and update the `plugins.updater.endpoints` URL in
   `app/src-tauri/tauri.conf.json` (and the signing key matching the configured `pubkey`).

## Desktop Linux & Windows

```bash
cd app
bun run tauri build
```

Outputs land in `app/src-tauri/target/release/bundle/`:

- **Linux**: `.deb`, `.rpm`, `.AppImage` (requires WebKitGTK 4.1 and the usual Tauri Linux build
  packages: `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `librsvg2-dev`, `patchelf`).
- **Windows** (on Windows or a Windows runner): NSIS `.exe` and MSI installers.

Updater artifacts (`latest.json`/signature files) are created because
`bundle.createUpdaterArtifacts` is enabled; host the static update JSON at the configured updater
endpoint. The in-app updater uses `tauri-plugin-updater` + `tauri-plugin-process` to download and
relaunch.

## Android Standard

Capabilities/config template: `app/src-tauri/tauri.android.standard.json`.

```bash
cd app
bun run tauri android init
bun run tauri android build --apk --config src-tauri/tauri.android.standard.json
```

Notes:
- `tauri-plugin-android-updater` provides in-app APK update check/download/install.
- Uses the system WebView, Android HTTP plugin, and the native LAN discovery/cache modules in the
  same Rust backend (UDP beacon listener; mDNS best-effort depending on device multicast support).
- Sign release APKs with a stable keystore so in-app updates can upgrade over existing installs.

## Android — Nintendo Switch (LineageOS/Android)

Capabilities/config template: `app/src-tauri/tauri.android.switch.json`.

```bash
cd app
cp src-tauri/capability-templates/default-switch.json src-tauri/capabilities/default-switch.json
bun run tauri android build --apk --config src-tauri/tauri.android.switch.json --features switch-input
```

Adds the optional `switch-input` Tauri plugin (`app/src-tauri/native/switch-input`, feature
`switch-input`) for Joy-Con/Pro controller buttons, sticks, touch, IMU, rumble, and feeds the
unified input API. Controller layout has no mouse hover; Panels' existing navlets, workspace
switcher and topbar collapse remain usable with touch and controller navigation.

## Release artifacts

| Platform | Artifacts |
| --- | --- |
| Linux desktop | `.deb`, `.rpm`, `.AppImage`, updater signatures |
| Windows desktop | `.msi`, NSIS `.exe`, updater signatures |
| Android Standard | signed `.apk`/`.aab` + Android update manifest |
| Android Switch | signed `.apk` with `switch-input` feature |
