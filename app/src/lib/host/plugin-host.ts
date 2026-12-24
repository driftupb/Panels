import {
  PANELS_API_VERSION,
  type PanelsWidgetContext,
  type WidgetModule,
  type WidgetMount,
  type WidgetMountResult,
} from "@panels/sdk"

export class WidgetCompatibilityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WidgetCompatibilityError"
  }
}

export function resolveMount(module: WidgetModule, mountName: string): WidgetMount {
  if (!module || typeof module !== "object") {
    throw new WidgetCompatibilityError("Widget bundle did not export a module")
  }
  if (module.panelsApiVersion === undefined) {
    throw new WidgetCompatibilityError("Widget bundle is missing panelsApiVersion")
  }
  if (module.panelsApiVersion !== PANELS_API_VERSION) {
    throw new WidgetCompatibilityError(
      `Widget targets Panels API v${module.panelsApiVersion}, host is v${PANELS_API_VERSION}`,
    )
  }
  const mounts = module.mounts as Record<string, unknown> | undefined
  let candidate: unknown = mounts?.[mountName]
  if (typeof candidate !== "function" && typeof module[mountName] === "function") {
    candidate = module[mountName]
  }
  if (typeof candidate !== "function" && mountName === "mount" && typeof module.mount === "function") {
    candidate = module.mount
  }
  if (typeof candidate !== "function" && typeof module.default === "function") {
    candidate = module.default
  }
  if (typeof candidate !== "function") {
    throw new WidgetCompatibilityError(
      `Widget bundle does not export mount "${mountName}"`,
    )
  }
  return candidate as WidgetMount
}

const moduleCache = new Map<string, Promise<WidgetModule>>()

export function loadWidgetModule(url: string): Promise<WidgetModule> {
  const cached = moduleCache.get(url)
  if (cached) return cached
  const promise = import(/* @vite-ignore */ url) as Promise<WidgetModule>
  moduleCache.set(url, promise)
  promise.catch(() => moduleCache.delete(url))
  return promise
}

export function clearWidgetModuleCache() {
  moduleCache.clear()
}

export async function mountWidgetModule(
  url: string,
  mountName: string,
  target: HTMLElement,
  context: PanelsWidgetContext,
): Promise<WidgetMountResult> {
  const module = await loadWidgetModule(url)
  const mount = resolveMount(module, mountName)
  const result = await mount(target, context)
  if (result && typeof (result as WidgetMountResult).destroy === "function") {
    return result as WidgetMountResult
  }
  return { destroy() {} }
}

export interface PanelsRuntimeGlobal {
  apiVersion: typeof PANELS_API_VERSION
  loadModule(url: string): Promise<WidgetModule>
  resolveMount(module: WidgetModule, mountName: string): WidgetMount
  mount(
    url: string,
    mountName: string,
    target: HTMLElement,
    context: PanelsWidgetContext,
  ): Promise<WidgetMountResult>
}

export function ensureRuntime(): PanelsRuntimeGlobal {
  const g = globalThis as unknown as { __PANELS_RUNTIME__?: PanelsRuntimeGlobal }
  if (!g.__PANELS_RUNTIME__) {
    g.__PANELS_RUNTIME__ = {
      apiVersion: PANELS_API_VERSION,
      loadModule: loadWidgetModule,
      resolveMount,
      mount: mountWidgetModule,
    }
  }
  return g.__PANELS_RUNTIME__
}

export function getRuntime(): PanelsRuntimeGlobal | undefined {
  return (globalThis as unknown as { __PANELS_RUNTIME__?: PanelsRuntimeGlobal }).__PANELS_RUNTIME__
}

ensureRuntime()
