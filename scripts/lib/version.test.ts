import { describe, expect, it } from "vitest"
import { bumpPatch, isSemver, parseWorkspaceVersion, setJsonVersion, setWorkspaceVersion } from "./version"

describe("version helpers", () => {
  it("patch-bumps plain semver", () => {
    expect(bumpPatch("0.1.0")).toBe("0.1.1")
    expect(bumpPatch("1.9.99")).toBe("1.9.100")
    expect(isSemver("1.2.3")).toBe(true)
    expect(isSemver("1.2")).toBe(false)
    expect(() => bumpPatch("1.2")).toThrow("plain semver")
  })

  it("reads and replaces only [workspace.package].version", () => {
    const cargo = [
      "[workspace]",
      'members = ["app"]',
      "",
      "[workspace.package]",
      'version = "0.1.0"',
      'edition = "2021"',
      "",
      "[package]",
      'name = "demo"',
      'version = "9.9.9"',
      "",
    ].join("\n")
    expect(parseWorkspaceVersion(cargo)).toBe("0.1.0")
    const updated = setWorkspaceVersion(cargo, "0.2.0")
    expect(parseWorkspaceVersion(updated)).toBe("0.2.0")
    expect(updated).toContain('name = "demo"')
    expect(updated).toContain('version = "9.9.9"')
    expect(updated).toContain('edition = "2021"')
  })

  it("replaces the JSON version field while keeping formatting", () => {
    const json = '{\n  "$schema": "x",\n  "version": "0.1.0",\n  "icons": [\n    "a.png"\n  ]\n}\n'
    const updated = setJsonVersion(json, "0.1.1")
    expect(JSON.parse(updated)).toMatchObject({ version: "0.1.1", icons: ["a.png"] })
    expect(updated).toContain('"icons": [\n    "a.png"\n  ]')
    expect(() => setJsonVersion('{"name":"no-version"}', "0.1.1")).toThrow("no version field")
  })
})
