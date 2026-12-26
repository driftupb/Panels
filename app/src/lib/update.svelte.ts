import { invokeTauri, isTauriRuntime } from "$lib/backend"

type UpdateStatus = "idle" | "checking" | "available" | "current" | "downloading" | "done" | "error"

/**
 * In-app update flow for the native app:
 * - Desktop: tauri-plugin-updater + tauri-plugin-process (download/install + relaunch)
 * - Android (Standard & Switch): tauri-plugin-android-updater APK flow
 * In a plain browser (dev/e2e) this is a harmless no-op.
 */
class UpdateStore {
  status = $state<UpdateStatus>("idle")
  version = $state<string | null>(null)
  message = $state("")
  progress = $state(0)
  private pending: any = null

  get android() {
    return typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)
  }

  async check() {
    if (!isTauriRuntime()) {
      this.status = "current"
      this.message = "Updates are available in the native desktop/Android app."
      return
    }
    this.status = "checking"
    this.message = ""
    this.version = null
    try {
      if (this.android) {
        const result = await invokeTauri<{
          available: boolean
          version?: string
          requiresReinstall?: boolean
          notes?: string
        }>("plugin:android-updater|check_update")
        if (result.available) {
          this.status = "available"
          this.version = result.version ?? "new version"
          this.message = result.requiresReinstall
            ? "A one-time reinstall is required before in-app updates are available."
            : result.notes ?? ""
        } else {
          this.status = "current"
          this.message = "You are running the latest version."
        }
        return
      }
      const { check } = await import("@tauri-apps/plugin-updater")
      const update = await check()
      if (update?.available) {
        this.pending = update
        this.status = "available"
        this.version = update.version ?? "new version"
        this.message = update.body ?? ""
      } else {
        this.status = "current"
        this.message = "You are running the latest version."
      }
    } catch (error) {
      this.status = "error"
      this.message = error instanceof Error ? error.message : String(error)
    }
  }

  async install() {
    if (this.status !== "available" || !isTauriRuntime()) return
    this.status = "downloading"
    this.progress = 0
    this.message = "Downloading update…"
    try {
      if (this.android) {
        await invokeTauri("plugin:android-updater|download_update")
        this.progress = 1
        const result = await invokeTauri<{ permissionRequired?: boolean; installerLaunched?: boolean }>(
          "plugin:android-updater|install_update",
        )
        if (result.permissionRequired) {
          this.status = "error"
          this.message = "Allow Panels to install apps in Android settings, then try again."
          return
        }
        this.status = "done"
        this.message = "Confirm the update in Android's installer."
        return
      }
      const update = this.pending
      if (!update) throw new Error("No pending update")
      let downloaded = 0
      let total = 0
      await update.downloadAndInstall((event: any) => {
        if (event.event === "Started") {
          downloaded = 0
          total = event.data?.contentLength ?? 0
        } else if (event.event === "Progress") {
          downloaded += event.data?.chunkLength ?? 0
          this.progress = total > 0 ? downloaded / total : 0
        } else if (event.event === "Finished") {
          this.progress = 1
        }
      })
      this.status = "done"
      this.message = "Update installed — relaunching…"
      const { relaunch } = await import("@tauri-apps/plugin-process")
      await relaunch()
    } catch (error) {
      this.status = "error"
      this.message = error instanceof Error ? error.message : String(error)
    }
  }
}

export const updates = new UpdateStore()
