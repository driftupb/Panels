import { isTauriRuntime } from "$lib/backend"
import * as remoraUpdater from "$lib/remoraUpdater"

type UpdateStatus = "idle" | "checking" | "available" | "current" | "downloading" | "verifying" | "installing" | "done" | "error"

/**
 * In-app update flow for the native app, served by Remora through the
 * `tauri-plugin-remora-updater` plugin on Linux, Windows and Android.
 * In a plain browser (dev/e2e) this is a harmless no-op.
 */
class UpdateStore {
  status = $state<UpdateStatus>("idle")
  version = $state<string | null>(null)
  message = $state("")
  progress = $state(0)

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
      const info = await remoraUpdater.check()
      if (info.available) {
        this.status = "available"
        this.version = info.version ?? "new version"
        this.message = info.notes ?? ""
      } else {
        this.status = "current"
        this.message = "You are running the latest version."
      }
    } catch (error) {
      this.status = "error"
      this.message = remoraUpdater.updaterErrorMessage(error)
    }
  }

  async install() {
    if (this.status !== "available" || !isTauriRuntime()) return
    this.status = "downloading"
    this.progress = 0
    this.message = "Downloading update…"
    try {
      await remoraUpdater.download((event) => {
        if (event.event === "started") {
          this.progress = 0
        } else if (event.event === "progress") {
          const { downloadedBytes, totalBytes } = event.data
          this.progress = totalBytes > 0 ? Math.min(downloadedBytes / totalBytes, 1) : 0
        } else if (event.event === "verifying") {
          this.status = "verifying"
          this.message = "Verifying update…"
        } else if (event.event === "finished") {
          this.progress = 1
        }
      })
      this.status = "installing"
      this.message = "Installing update…"
      const result = await remoraUpdater.install()
      if (result.status === "permission_required") {
        // Keep the Install button available so the user can retry after granting.
        this.status = "available"
        this.message = "Allow Panels to install apps in Android settings, then tap Install again."
        return
      }
      if (result.status === "up_to_date") {
        this.status = "current"
        this.message = "You are running the latest version."
        return
      }
      this.status = "done"
      this.message =
        result.status === "launched"
          ? `Update ${result.version} installed — launching the new version…`
          : `Update ${result.version} installed — relaunching…`
    } catch (error) {
      this.status = "error"
      this.message = remoraUpdater.updaterErrorMessage(error)
    }
  }
}

export const updates = new UpdateStore()
