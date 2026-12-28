// Bindings for the `remora-updater` Tauri plugin (v0.2.0). Kept in-tree so the
// app build does not depend on fetching the private plugin repository from
// GitHub; the command names and payloads mirror the plugin's `dist-js`.
import { Channel, invoke } from "@tauri-apps/api/core"

/** Selected artifact metadata returned by Remora. */
export interface UpdateArtifact {
  id: number
  filename: string
  kind: string
  arch: string
  sizeBytes: number
  sha256: string
}

/** Result of checking Remora for an update. */
export interface UpdateCheck {
  available: boolean
  currentVersion: string
  version: string | null
  notes: string | null
  publishedAt: string | null
  artifact: UpdateArtifact | null
  /** True when a file with the expected size is already in the update cache. */
  downloaded: boolean
}

/** Result of downloading and verifying an update. */
export interface DownloadResult {
  version: string
  filename: string
  sizeBytes: number
  sha256: string
  /** True when an already-verified cached copy was reused. */
  cached: boolean
}

/** Result of installing an update. */
export type InstallResult =
  | { status: "up_to_date"; currentVersion: string }
  | { status: "launched"; version: string }
  | { status: "installed"; version: string }
  | { status: "permission_required"; version: string }

/** Progress events emitted during download and verification. */
export type DownloadEvent =
  | { event: "started"; data: { version: string; totalBytes: number } }
  | { event: "progress"; data: { downloadedBytes: number; totalBytes: number } }
  | { event: "verifying"; data: { downloadedBytes: number; totalBytes: number } }
  | { event: "finished"; data: { downloadedBytes: number; totalBytes: number } }

/** Snapshot of the updater state. */
export interface UpdaterStatus {
  state: "idle" | "checking" | "available" | "downloading" | "verifying" | "ready" | "installing" | "error"
  currentVersion: string
  version: string | null
  downloadedBytes: number
  totalBytes: number
  error: string | null
}

/** Structured error rejected by the plugin commands. */
export interface UpdaterError {
  code: string
  message: string
  details?: unknown
}

/** True when `value` looks like an error returned by the updater plugin. */
export function isUpdaterError(value: unknown): value is UpdaterError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  )
}

/** Extract a readable message from an unknown thrown value. */
export function updaterErrorMessage(error: unknown): string {
  if (isUpdaterError(error)) {
    return error.message
  }
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

/** Query Remora for a newer release compatible with this device. */
export function check(): Promise<UpdateCheck> {
  return invoke<UpdateCheck>("plugin:remora-updater|check")
}

/** Read the current updater state. */
export function status(): Promise<UpdaterStatus> {
  return invoke<UpdaterStatus>("plugin:remora-updater|status")
}

/** Download and verify the newest available update. */
export function download(onProgress?: (event: DownloadEvent) => void): Promise<DownloadResult> {
  return invokeWithProgress<DownloadResult>("download", onProgress)
}

/** Install the update that was downloaded by {@link download}. */
export function install(): Promise<InstallResult> {
  return invoke<InstallResult>("plugin:remora-updater|install")
}

/** Check, download, and install in one call. */
export function downloadAndInstall(onProgress?: (event: DownloadEvent) => void): Promise<InstallResult> {
  return invokeWithProgress<InstallResult>("download_and_install", onProgress)
}

async function invokeWithProgress<T>(command: string, onProgress?: (event: DownloadEvent) => void): Promise<T> {
  const onProgressChannel = new Channel<DownloadEvent>()
  if (onProgress) {
    onProgressChannel.onmessage = onProgress
  }
  return invoke<T>(`plugin:remora-updater|${command}`, {
    onProgress: onProgressChannel,
  })
}
