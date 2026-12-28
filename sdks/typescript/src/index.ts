export * from "./types.ts"
export * from "./protocol.ts"

import { PANELS_API_VERSION } from "./types.ts"

/** Default runtime mount name used when a manifest omits `mountName`. */
export const DEFAULT_MOUNT_NAME = "mount"

/** Helper for widget authors: declares the exported mount and pins the API version. */
export function defineWidget(mount: import("./types").WidgetMount) {
  return {
    panelsApiVersion: PANELS_API_VERSION,
    mount,
  }
}

/** Helper for multi-mount bundles. */
export function defineMounts(mounts: Record<string, import("./types").WidgetMount>) {
  return {
    panelsApiVersion: PANELS_API_VERSION,
    mounts,
  }
}
