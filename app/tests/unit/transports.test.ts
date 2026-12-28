import { describe, expect, it } from "vitest"
import { HttpTransport } from "$lib/transports/http"
import { probeAddress, resetTransportRegistry } from "$lib/transports/registry"

// The transport implementation and its full test matrix live in @panels/client.
// These tests verify the app wrapper and transport registry still wire up.
describe("app transport wrapper", () => {
  it("exposes the shared PanelsClient implementation", () => {
    const transport = new HttpTransport()
    expect(transport.id).toBe("http")
    expect(typeof transport.probe).toBe("function")
    expect(typeof transport.diagnostics).toBe("function")
  })

  it("returns no probe results for an unreachable address", async () => {
    resetTransportRegistry()
    const result = await probeAddress("http://127.0.0.1:1")
    expect(result.probes).toEqual([])
    expect(result.best).toBeNull()
  })
})
