import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import path from "node:path"
import { validateInfo, validateManifest, validateWsFrame } from "../src/index"
import { buildBeacon } from "../src/server"

const fixtures = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "../../../protocol/fixtures.json"), "utf8"),
)

describe("shared protocol fixtures", () => {
  it("validates the golden info, manifest and websocket frames", () => {
    expect(validateInfo(fixtures.info).errors).toEqual([])
    expect(validateManifest(fixtures.manifest).errors).toEqual([])
    for (const frame of [...fixtures.clientWsFrames, ...fixtures.serverWsFrames]) {
      expect(validateWsFrame(frame).valid, JSON.stringify(frame)).toBe(true)
    }
    for (const invalid of fixtures.invalidInfo) expect(validateInfo(invalid).valid).toBe(false)
    for (const invalid of fixtures.invalidWsFrames) expect(validateWsFrame(invalid).valid).toBe(false)
  })

  it("builds the exact golden beacon packet", () => {
    const beacon = buildBeacon(fixtures.info, {
      port: fixtures.beacon.port,
      host: fixtures.beacon.host,
      ttlMs: fixtures.beacon.ttlMs,
    })
    expect(beacon).toEqual(fixtures.beacon)
  })
})
