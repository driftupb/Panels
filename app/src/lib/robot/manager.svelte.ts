import {
  assertValidManifest,
  type AuthCredentials,
  type RobotInfo,
  type RobotManifest,
  type SavedRobotProfile,
  type SettingValue,
  type TransportEvent,
} from "@panels/sdk"
import { tick } from "svelte"
import { manager as gridManagerStore } from "$lib/grid/widgets.svelte"
import { registry } from "$lib/widgets/registry.svelte"
import { globalSettings } from "$lib/global-settings.svelte"
import { global } from "$lib/state.svelte"
import { HttpTransport, normalizeAddress } from "$lib/transports/http"
import { probeAddress } from "$lib/transports/registry"
import { AuthError, HttpError, NetworkError, RequestTimeoutError } from "$lib/transports/errors"
import { isTauriRuntime } from "$lib/backend"
import { profiles } from "./profiles.svelte"
import { discovery } from "./discovery.svelte"
import { robotSettings } from "./settings.svelte"
import { unifiedInput } from "./input.svelte"
import { AssetCache, LocalStorageCacheStorage, MemoryCacheStorage } from "./cache"
import { defaultSettingsFromSchema } from "./settings-schema"
import { TauriCacheStorage } from "./tauri-cache"

export type RobotStatus =
  | "idle"
  | "connecting"
  | "online"
  | "offline"
  | "auth-required"
  | "error"

export interface AuthPrompt {
  profile: SavedRobotProfile
  kind: "key" | "account"
  message: string
  error?: string
}

function absoluteIcon(baseUrl: string, icon: string | undefined): string | undefined {
  if (!icon) return undefined
  if (/^(data:|blob:|https?:)/i.test(icon)) return icon
  try {
    return new URL(icon, `${baseUrl.replace(/\/$/, "")}/`).toString()
  } catch {
    return icon
  }
}

class RobotManager {
  activeProfile = $state<SavedRobotProfile | null>(null)
  info = $state<RobotInfo | null>(null)
  manifest = $state<RobotManifest | null>(null)
  status = $state<RobotStatus>("idle")
  offline = $state(false)
  connectionState = $state<"disconnected" | "connected" | "reconnecting">("disconnected")
  error = $state<string | null>(null)
  authPrompt = $state<AuthPrompt | null>(null)
  assetGeneration = $state(0)
  assetStats = $state({ downloaded: 0, reused: 0, removed: 0, lastSyncAt: 0 })
  visibleWidgets = $state<string[]>([])
  initialized = $state(false)
  busy = $state(false)

  private transport: HttpTransport | null = null
  private cache: AssetCache | null = null
  private sessionId = 0
  private unsubTransport: (() => void) | null = null
  private styleLinks: HTMLLinkElement[] = []
  private widgetVisibility = new Map<string, { widgetId: string }>()
  private offlineRetryTimer: ReturnType<typeof setInterval> | null = null
  private globalUnsub: (() => void) | null = null
  private syncingContext = false
  private assetsReloadChain: Promise<void> = Promise.resolve()
  private offlineRetryProbing = false

  get connected() {
    return this.status === "online"
  }

  get ready() {
    return Boolean(this.activeProfile && this.info && this.manifest && (this.status === "online" || this.status === "offline"))
  }

  async init() {
    if (this.initialized) return
    this.initialized = true
    await profiles.load()
    discovery.start()
    unifiedInput.start()
    this.globalUnsub = globalSettings.subscribe(() => this.syncContext())
    const lastId = profiles.lastActiveId
    if (lastId) {
      const profile = profiles.get(lastId)
      if (profile) {
        await this.activateProfile(profile, profile.credentials ?? {})
      }
    }
  }

  dispose() {
    discovery.stop()
    unifiedInput.stop()
    this.globalUnsub?.()
    this.globalUnsub = null
    this.clearOfflineRetry()
    if (this.unsubTransport) this.unsubTransport()
  }

  getTransport(): HttpTransport | null {
    return this.transport
  }

  getCache(): AssetCache {
    if (!this.cache) {
      if (isTauriRuntime()) {
        this.cache = new AssetCache(new TauriCacheStorage())
      } else if (typeof localStorage !== "undefined") {
        this.cache = new AssetCache(new LocalStorageCacheStorage())
      } else {
        this.cache = new AssetCache(new MemoryCacheStorage())
      }
    }
    return this.cache
  }

  /** Exposed so tests and the offline banner can inspect the cache directly. */
  setCache(cache: AssetCache) {
    this.cache = cache
  }

  async getAssetUrl(assetPath: string): Promise<string> {
    const id = this.activeProfile?.id
    if (!id) throw new Error("No active robot")
    return this.getCache().getBlobUrl(id, assetPath)
  }

  // ---------------------------------------------------------------------------
  // Connecting / switching
  // ---------------------------------------------------------------------------

  async connectToAddress(address: string): Promise<boolean> {
    const trimmed = address.trim()
    if (!trimmed) {
      this.error = "Enter a robot address"
      return false
    }
    this.busy = true
    this.error = null
    try {
      const detected = await probeAddress(trimmed)
      if (!detected.best) {
        this.error = `No Panels robot answered at ${trimmed}`
        if (!this.activeProfile) this.status = "error"
        return false
      }
      const { info, baseUrl, transport: transportId } = detected.best
      const existing = profiles.get(info.id)
      const profile: SavedRobotProfile = {
        ...(existing ?? {}),
        id: info.id,
        name: info.name,
        description: info.description,
        lastAddress: baseUrl,
        transport: transportId,
        authMode: info.auth.mode,
        icon: existing?.icon && existing.icon.startsWith("data:") ? existing.icon : absoluteIcon(baseUrl, info.icon),
      }
      profiles.upsert(profile)
      return await this.activateProfile(profile, profile.credentials ?? {})
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
      if (!this.activeProfile) this.status = "error"
      return false
    } finally {
      this.busy = false
    }
  }

  async connectDiscovered(robot: { id: string; name: string; address: string }): Promise<boolean> {
    return this.connectToAddress(robot.address)
  }

  async connectProfile(profile: SavedRobotProfile): Promise<boolean> {
    return this.activateProfile(profile, profile.credentials ?? {})
  }

  /** Open a previously cached robot immediately without probing the network. */
  async openOffline(profileInput: SavedRobotProfile): Promise<boolean> {
    this.clearOfflineRetry()
    const session = ++this.sessionId
    this.busy = true
    this.error = null
    this.authPrompt = null
    await this.teardownActive(session)
    if (session !== this.sessionId) return false
    this.status = "connecting"
    try {
      const cached = await this.getCache().loadOffline(profileInput.id)
      if (!cached) {
        this.status = "error"
        this.error = `No cached dashboard available for ${profileInput.name || profileInput.id}`
        return false
      }
      if (session !== this.sessionId) return false
      const inert = new HttpTransport()
      inert.info = cached.info
      this.transport = inert
      const profile: SavedRobotProfile = { ...profileInput, cached: true }
      profiles.update(profile.id, { cached: true })
      await this.finishActivation(profile, cached.info, cached.manifest, null, true, session)
      if (session !== this.sessionId) return false
      this.startOfflineRetry(profile)
      return true
    } catch (error) {
      this.status = "error"
      this.error = error instanceof Error ? error.message : String(error)
      return false
    } finally {
      if (session === this.sessionId) this.busy = false
    }
  }

  async activateProfile(
    profileInput: SavedRobotProfile,
    credentials: AuthCredentials,
    opts: { reconnect?: boolean } = {},
  ): Promise<boolean> {
    if (!opts.reconnect) this.clearOfflineRetry()
    const session = ++this.sessionId
    this.busy = true
    this.error = null
    this.authPrompt = null

    // Fully detach the previous robot: unmount UI, disconnect WS/polling, clear topics & blob URLs.
    await this.teardownActive(session)
    if (session !== this.sessionId) return false

    const profile: SavedRobotProfile = { ...profileInput }
    this.status = "connecting"
    const transport = new HttpTransport()
    this.transport = transport
    this.connectionState = "disconnected"
    const unsubLocal = transport.onEvent((event) => this.handleTransportEvent(event))
    this.unsubTransport = unsubLocal
    const cleanupLocal = async () => {
      unsubLocal()
      if (this.unsubTransport === unsubLocal) this.unsubTransport = null
      await transport.disconnect().catch(() => {})
      if (this.transport === transport) this.transport = null
    }

    try {
      const info = await transport.connect(profile, credentials)
      if (session !== this.sessionId) {
        await cleanupLocal()
        return false
      }

      // Persist accepted credentials per robot profile.
      const accepted = transport.credentials
      const updated: SavedRobotProfile = {
        ...profile,
        credentials: {
          ...(profile.credentials ?? {}),
          ...(accepted.key ? { key: accepted.key } : {}),
          ...(accepted.token ? { token: accepted.token } : {}),
        },
        lastConnectedAt: Date.now(),
      }

      // Fetch the manifest, then sync the on-disk cache (zero downloads on version match).
      const manifestRaw = await transport.request<RobotManifest>("/panels/v1/manifest")
      if (session !== this.sessionId) {
        await cleanupLocal()
        return false
      }
      const manifest = assertValidManifest(manifestRaw)

      const cache = this.getCache()
      const sync = await cache.sync(info.id, manifest, transport)
      if (session !== this.sessionId) {
        await cleanupLocal()
        return false
      }
      await cache.saveInfo(info.id, info)
      this.assetStats = {
        downloaded: sync.downloaded,
        reused: sync.reused,
        removed: sync.removed,
        lastSyncAt: Date.now(),
      }

      // Cache the robot icon so saved/offline lists render without the robot online.
      if (info.icon && sync.index.files[info.icon]) {
        try {
          updated.icon = await cache.getDataUrl(info.id, info.icon)
        } catch {
          updated.icon = absoluteIcon(profile.lastAddress, info.icon)
        }
      } else {
        updated.icon = absoluteIcon(profile.lastAddress, info.icon) ?? updated.icon
      }
      updated.cached = true
      profiles.upsert(updated)

      await this.finishActivation(updated, info, manifest, transport, false, session)
      if (session !== this.sessionId) {
        await cleanupLocal()
        return false
      }
      return true
    } catch (error) {
      if (session !== this.sessionId) {
        await cleanupLocal()
        return false
      }
      return await this.handleActivationFailure(profile, credentials, error, transport, session)
    } finally {
      if (session === this.sessionId) this.busy = false
    }
  }

  private async handleActivationFailure(
    profile: SavedRobotProfile,
    credentials: AuthCredentials,
    error: unknown,
    transport: HttpTransport,
    session: number,
  ): Promise<boolean> {
    const isNetworkFailure =
      error instanceof NetworkError ||
      error instanceof RequestTimeoutError ||
      error instanceof TypeError ||
      (error instanceof Error &&
        /No Panels robot answered|fetch failed|network|ECONN|ENOTFOUND|timed out/i.test(error.message))

    if (error instanceof AuthError) {
      await this.teardownActive(session)
      if (session !== this.sessionId) return false
      this.status = "auth-required"
      this.authPrompt = {
        profile,
        kind: error.kind === "account" ? "account" : "key",
        message: error.message,
      }
      return false
    }

    // Only genuine network/timeout failures fall back to the offline cache.
    if (isNetworkFailure) {
      try {
        const cached = await this.getCache().loadOffline(profile.id)
        if (cached && session === this.sessionId) {
          if (this.unsubTransport) {
            this.unsubTransport()
            this.unsubTransport = null
          }
          await transport.disconnect().catch(() => {})
          this.transport = null
          // Keep an inert transport instance for widget contexts in offline mode.
          const inert = new HttpTransport()
          inert.info = cached.info
          this.transport = inert
          await this.finishActivation(profile, cached.info, cached.manifest, null, true, session)
          if (session !== this.sessionId) return false
          this.startOfflineRetry(profile)
          profiles.update(profile.id, { cached: true })
          return true
        }
      } catch {
        // fall through to error state
      }
    }

    this.status = "error"
    this.error =
      error instanceof Error
        ? error.message
        : `Unable to connect to ${profile.name || profile.id}`
    if (this.unsubTransport) {
      this.unsubTransport()
      this.unsubTransport = null
    }
    await transport.disconnect().catch(() => {})
    if (this.transport === transport) this.transport = null
    return false
  }

  private async finishActivation(
    profile: SavedRobotProfile,
    info: RobotInfo,
    manifest: RobotManifest,
    transport: HttpTransport | null,
    offline: boolean,
    session: number,
  ) {
    if (session !== this.sessionId) return
    const robotId = info.id
    const cache = this.getCache()

    registry.setRobot(robotId, info, manifest)
    this.injectStyles(robotId, manifest)

    // Configure schema-driven settings with defaults before mounting widgets.
    const defaults = defaultSettingsFromSchema(manifest.settingsSchema)
    let initialValues = defaults
    if (!offline && transport && info.capabilities.settings) {
      try {
        const values = await transport.request<Record<string, SettingValue>>("/panels/v1/settings")
        if (values && typeof values === "object") initialValues = { ...defaults, ...values }
      } catch (error) {
        if (error instanceof AuthError) throw error
        // settings endpoint may be optional; keep schema defaults
      }
    }
    if (session !== this.sessionId) return

    robotSettings.configure(
      manifest.settingsSchema,
      initialValues,
      async (key, value) => {
        if (!transport || offline) throw new Error("Robot is offline")
        await transport.request("/panels/v1/settings", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ [key]: value }),
        })
      },
      async (key) => {
        if (!transport || offline) throw new Error("Robot is offline")
        return transport.request(`/panels/v1/actions/${encodeURIComponent(key)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        })
      },
    )

    this.widgetVisibility.clear()
    this.visibleWidgets = []
    gridManagerStore.manager.loadRobot(robotId, manifest.templates)

    this.activeProfile = { ...profile, id: robotId, name: info.name, description: info.description }
    this.info = info
    this.manifest = manifest
    this.offline = offline
    this.status = offline ? "offline" : "online"
    this.connectionState = offline
      ? "disconnected"
      : transport?.diagnostics().wsOpen
        ? "connected"
        : info.capabilities.ws
          ? "reconnecting"
          : "connected"
    profiles.setLastActiveId(robotId)
    profiles.update(robotId, { lastConnectedAt: Date.now(), cached: true })
    this.assetGeneration += 1

    await tick()
    if (session !== this.sessionId) return
    this.syncContext()
  }

  private injectStyles(robotId: string, manifest: RobotManifest) {
    for (const link of this.styleLinks) link.remove()
    this.styleLinks = []
    if (typeof document === "undefined") return
    const cache = this.getCache()
    for (const asset of manifest.assets) {
      if (asset.kind !== "style" && !asset.path.endsWith(".css")) continue
      const link = document.createElement("link")
      link.rel = "stylesheet"
      link.dataset.robot = robotId
      link.dataset.asset = asset.path
      link.href = ""
      document.head.appendChild(link)
      this.styleLinks.push(link)
      void cache
        .getBlobUrl(robotId, asset.path)
        .then((url) => {
          if (link.isConnected) link.href = url
        })
        .catch(() => {})
    }
  }

  private startOfflineRetry(profile: SavedRobotProfile) {
    this.clearOfflineRetry()
    this.offlineRetryTimer = setInterval(async () => {
      if (this.status !== "offline" || !this.activeProfile || this.activeProfile.id !== profile.id) {
        this.clearOfflineRetry()
        return
      }
      if (this.offlineRetryProbing || this.busy) return
      this.offlineRetryProbing = true
      const session = this.sessionId
      try {
        const probe = await probeAddress(profile.lastAddress)
        if (!probe.best) return
        if (
          this.sessionId !== session ||
          this.status !== "offline" ||
          this.activeProfile?.id !== profile.id
        ) {
          return
        }
        this.clearOfflineRetry()
        await this.activateProfile(profile, profile.credentials ?? {}, { reconnect: true })
      } finally {
        this.offlineRetryProbing = false
      }
    }, 3000)
  }

  private clearOfflineRetry() {
    if (this.offlineRetryTimer !== null) clearInterval(this.offlineRetryTimer)
    this.offlineRetryTimer = null
  }

  async retryConnection(): Promise<boolean> {
    const profile = this.activeProfile ?? this.authPrompt?.profile
    if (!profile) return false
    this.clearOfflineRetry()
    return this.activateProfile(profile, profile.credentials ?? {}, { reconnect: true })
  }

  async disconnectRobot() {
    this.sessionId += 1
    this.clearOfflineRetry()
    this.authPrompt = null
    this.error = null
    await this.teardownActive(this.sessionId)
    this.status = "idle"
    profiles.setLastActiveId(null)
  }

  private async teardownActive(session: number) {
    this.clearOfflineRetry()
    const previousRobot = this.activeProfile?.id
    this.offline = false
    if (this.unsubTransport) {
      this.unsubTransport()
      this.unsubTransport = null
    }
    if (this.transport) {
      const oldTransport = this.transport
      this.transport = null
      await oldTransport.disconnect().catch(() => {})
    }
    for (const link of this.styleLinks) link.remove()
    this.styleLinks = []
    if (previousRobot) this.getCache().revokeRobot(previousRobot)
    this.widgetVisibility.clear()
    this.visibleWidgets = []
    robotSettings.clear()
    registry.clearRobot()
    gridManagerStore.manager.clear()
    this.activeProfile = null
    this.info = null
    this.manifest = null
    this.connectionState = "disconnected"
    if (this.status !== "connecting" && this.status !== "error" && this.status !== "auth-required") {
      this.status = "idle"
    }
    if (session === this.sessionId) await tick()
  }

  // ---------------------------------------------------------------------------
  // Auth
  // ---------------------------------------------------------------------------

  async submitAuth(input: { key?: string; username?: string; password?: string }): Promise<boolean> {
    const prompt = this.authPrompt
    if (!prompt) return false
    const stored = profiles.get(prompt.profile.id) ?? prompt.profile
    this.busy = true
    try {
      if (prompt.kind === "key") {
        const key = input.key?.trim()
        if (!key) {
          this.authPrompt = { ...prompt, error: "Enter an API key" }
          return false
        }
        const next: SavedRobotProfile = {
          ...stored,
          authMode: "key",
          credentials: { ...(stored.credentials ?? {}), key },
        }
        // Only persist the key after activateProfile verifies it with the robot.
        this.authPrompt = null
        return await this.activateProfile(next, { key })
      }

      const username = input.username?.trim() ?? ""
      const password = input.password ?? ""
      if (!username || !password) {
        this.authPrompt = { ...prompt, error: "Enter username and password" }
        return false
      }
      const transport = new HttpTransport()
      transport.baseUrl = normalizeAddress(stored.lastAddress)
      const { token } = await transport.login(username, password)
      const next: SavedRobotProfile = {
        ...stored,
        authMode: "account",
        credentials: { ...(stored.credentials ?? {}), token },
      }
      // Login already verified the token server-side; persist it before activating.
      if (profiles.get(stored.id)) {
        profiles.update(stored.id, { authMode: "account", credentials: next.credentials })
      }
      this.authPrompt = null
      return await this.activateProfile(next, { token })
    } catch (error) {
      const message =
        error instanceof AuthError
          ? "Invalid credentials — try again"
          : error instanceof Error
            ? error.message
            : String(error)
      this.authPrompt = { ...prompt, error: message }
      return false
    } finally {
      this.busy = false
    }
  }

  async cancelAuth() {
    this.authPrompt = null
    this.error = null
    if (this.activeProfile) {
      this.sessionId += 1
      this.clearOfflineRetry()
      await this.teardownActive(this.sessionId)
      this.status = "idle"
    } else if (this.status === "auth-required") {
      this.status = "idle"
    }
  }

  // ---------------------------------------------------------------------------
  // Events, hot reload, settings & context
  // ---------------------------------------------------------------------------

  private handleTransportEvent(event: TransportEvent) {
    switch (event.type) {
      case "connection":
        this.connectionState = event.state
        if (
          event.state === "connected" &&
          this.status === "online" &&
          this.activeProfile &&
          !this.offline
        ) {
          void this.checkAssetsOnReconnect()
        }
        break
      case "assets.changed":
        void this.handleAssetsChanged(event.assetsVersion)
        break
      case "settings.changed":
        robotSettings.replace(event.settings)
        break
      case "notification":
        global.notificationsManager.add(event.message, event.level ?? "info")
        break
      case "auth.required":
        if (this.activeProfile) {
          this.status = "auth-required"
          if (!this.authPrompt) {
            this.authPrompt = {
              profile: this.activeProfile,
              kind: event.kind,
              message:
                event.kind === "account"
                  ? "Your session expired. Log in again."
                  : "The robot rejected your API key.",
            }
          }
        }
        break
    }
  }

  handleAssetsChanged(nextVersion?: string): Promise<void> {
    const session = this.sessionId
    const run = this.assetsReloadChain.then(() => this.runAssetsReload(nextVersion, session))
    this.assetsReloadChain = run.catch(() => {})
    return run
  }

  private async runAssetsReload(nextVersion: string | undefined, session: number) {
    const transport = this.transport
    const profile = this.activeProfile
    const info = this.info
    if (!transport || !profile || !info || this.offline || session !== this.sessionId) return
    if (nextVersion && this.manifest && nextVersion === this.manifest.assetsVersion) return
    try {
      const manifestRaw = await transport.request<RobotManifest>("/panels/v1/manifest")
      if (session !== this.sessionId) return
      const manifest = assertValidManifest(manifestRaw)
      if (this.manifest && manifest.assetsVersion === this.manifest.assetsVersion) return
      const cache = this.getCache()
      const sync = await cache.sync(profile.id, manifest, transport)
      if (session !== this.sessionId) return
      this.assetStats = {
        downloaded: sync.downloaded,
        reused: sync.reused,
        removed: sync.removed,
        lastSyncAt: Date.now(),
      }
      const updatedInfo = { ...info, assetsVersion: manifest.assetsVersion }
      this.info = updatedInfo
      this.manifest = manifest
      await cache.saveInfo(profile.id, updatedInfo)
      if (session !== this.sessionId) return
      registry.setRobot(profile.id, updatedInfo, manifest)
      robotSettings.schema = manifest.settingsSchema
      this.injectStyles(profile.id, manifest)
      // Remount active widgets/navlets in place; grid layout is deliberately untouched.
      this.assetGeneration += 1
      global.notificationsManager.add(`Robot assets updated to ${manifest.assetsVersion}`)
    } catch (error) {
      if (session !== this.sessionId || error instanceof AuthError) return
      global.notificationsManager.add(
        `Asset hot-reload failed: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      )
    }
  }

  private async checkAssetsOnReconnect() {
    const profile = this.activeProfile
    const transport = this.transport
    const session = this.sessionId
    if (!profile || !transport || this.offline) return
    try {
      const probe = await transport.probe(profile.lastAddress)
      if (!probe || session !== this.sessionId || this.offline) return
      if (this.manifest && probe.info.assetsVersion !== this.manifest.assetsVersion) {
        await this.handleAssetsChanged(probe.info.assetsVersion)
      }
    } catch {
      // best-effort reconnect probe
    }
  }

  setWidgetVisibility(instanceKey: string, widgetId: string, visible: boolean) {
    if (visible) this.widgetVisibility.set(instanceKey, { widgetId })
    else this.widgetVisibility.delete(instanceKey)
    const unique = [...new Set([...this.widgetVisibility.values()].map((v) => v.widgetId))].sort()
    if (unique.length === this.visibleWidgets.length && unique.every((v, i) => v === this.visibleWidgets[i])) {
      return
    }
    this.visibleWidgets = unique
    this.syncContext()
  }

  removeWidgetVisibility(instanceKey: string) {
    if (!this.widgetVisibility.has(instanceKey)) return
    this.widgetVisibility.delete(instanceKey)
    const unique = [...new Set([...this.widgetVisibility.values()].map((v) => v.widgetId))].sort()
    if (unique.length !== this.visibleWidgets.length || !unique.every((v, i) => v === this.visibleWidgets[i])) {
      this.visibleWidgets = unique
      this.syncContext()
    }
  }

  syncContext() {
    if (!this.transport || this.offline || !this.info) return
    if (this.syncingContext) return
    this.syncingContext = true
    queueMicrotask(() => {
      this.syncingContext = false
      const transport = this.transport
      if (!transport || this.offline) return
      const activeTopics = transport.diagnostics().activeTopics
      transport.syncClientContext({
        ...globalSettings.contextPart(),
        visibleWidgets: [...this.visibleWidgets],
        activeTopics,
      })
    })
  }
}

export const robotManager = new RobotManager()
