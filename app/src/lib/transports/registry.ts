import type { RobotProbeResult, TransportAdapter } from "@panels/sdk"
import { HttpTransport } from "./http"

type AdapterFactory = () => TransportAdapter

const factories: AdapterFactory[] = []
let sharedHttp: HttpTransport | null = null

export function registerTransport(factory: AdapterFactory) {
  factories.push(factory)
}

export function getHttpTransport(): HttpTransport {
  if (!sharedHttp) sharedHttp = new HttpTransport()
  return sharedHttp
}

/** Ordered built-in adapters. Future transports (gRPC, ROSBridge, MAVLink...) register here. */
export function getTransports(): TransportAdapter[] {
  if (factories.length === 0) {
    registerTransport(() => getHttpTransport())
  }
  return factories.map((f) => f())
}

export interface ProbeAllResult {
  probes: RobotProbeResult[]
  best: RobotProbeResult | null
}

export async function probeAddress(address: string): Promise<ProbeAllResult> {
  const adapters = getTransports()
  const results = await Promise.all(
    adapters.map(async (adapter) => {
      try {
        return await adapter.probe(address)
      } catch {
        return null
      }
    }),
  )
  const probes = results.filter((r): r is RobotProbeResult => r !== null)
  probes.sort((a, b) => (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999))
  return { probes, best: probes[0] ?? null }
}

export function resetTransportRegistry() {
  factories.length = 0
  sharedHttp = null
}
