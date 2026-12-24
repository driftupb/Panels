import { describe, expect, it } from "vitest"
import {
  WidgetCompatibilityError,
  ensureRuntime,
  resolveMount,
} from "$lib/host/plugin-host"

const fakeMount = () => ({ destroy() {} })

describe("plugin host mount resolution", () => {
  it("resolves mounts maps, named exports, mount and default", () => {
    expect(resolveMount({ panelsApiVersion: 1, mounts: { widget: fakeMount } } as any, "widget")).toBe(fakeMount)
    expect(resolveMount({ panelsApiVersion: 1, widget: fakeMount } as any, "widget")).toBe(fakeMount)
    expect(resolveMount({ panelsApiVersion: 1, mount: fakeMount } as any, "mount")).toBe(fakeMount)
    expect(resolveMount({ panelsApiVersion: 1, default: fakeMount } as any, "anything")).toBe(fakeMount)
  })

  it("rejects incompatible API versions and missing mounts", () => {
    expect(() => resolveMount({ panelsApiVersion: 2, mount: fakeMount } as any, "mount")).toThrow(
      WidgetCompatibilityError,
    )
    expect(() => resolveMount({ panelsApiVersion: 2, mount: fakeMount } as any, "mount")).toThrow(
      /API v2.*v1/,
    )
    expect(() => resolveMount({ panelsApiVersion: 1 } as any, "mount")).toThrow(/does not export mount/)
    expect(() => resolveMount(null as any, "mount")).toThrow(WidgetCompatibilityError)
    expect(() => resolveMount({ mount: fakeMount } as any, "mount")).toThrow(/missing panelsApiVersion/)
    expect(() => resolveMount({ panelsApiVersion: 1, widgets: { mount: fakeMount } } as any, "mount")).toThrow(
      /does not export mount/,
    )
  })

  it("exposes the shared runtime on globalThis", () => {
    const runtime = ensureRuntime()
    expect((globalThis as any).__PANELS_RUNTIME__).toBe(runtime)
    expect(runtime.apiVersion).toBe(1)
    expect(runtime.resolveMount).toBe(resolveMount)
  })
})
