import { describe, expect, it } from "vitest"
import { build } from "vite"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { execFileSync } from "node:child_process"
import { panelsConfig } from "../src/vite"

const root = path.resolve(import.meta.dirname, "..", "fixtures")

/** Import a compiled bundle in a fresh Node process with a browser-like DOM. */
function inspectBundle(bundlePath: string) {
  const script = `
    import { Window } from "happy-dom";
    const win = new Window({ url: "http://localhost/" });
    const set = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    set("window", win);
    set("document", win.document);
    set("navigator", win.navigator);
    set("HTMLElement", win.HTMLElement);
    set("Element", win.Element);
    set("Node", win.Node);
    set("Text", win.Text);
    set("Comment", win.Comment);
    set("CustomEvent", win.CustomEvent);
    set("Event", win.Event);
    set("MutationObserver", win.MutationObserver);
    set("getComputedStyle", win.getComputedStyle.bind(win));
    set("requestAnimationFrame", (cb) => setTimeout(cb, 0));
    const mod = await import(${JSON.stringify(pathToFileURL(bundlePath).href)});
    const result = { panelsApiVersion: mod.panelsApiVersion, mountType: typeof mod.mount, keys: Object.keys(mod) };
    if (${JSON.stringify(path.basename(bundlePath))} && process.env.CALL_VANILLA === "1") {
      const target = { textContent: "" };
      const instance = mod.mount(target, { robotId: "r1" });
      result.text = target.textContent;
      instance.destroy();
      result.after = target.textContent;
    }
    console.log(JSON.stringify(result));
  `
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: path.resolve(root, "..", ".."),
    encoding: "utf8",
  })
  return JSON.parse(out.trim().split("\n").at(-1)!)
}

describe("@panels/sdk/vite panelsConfig", () => {
  for (const framework of ["vanilla", "svelte", "react"] as const) {
    it(`compiles a ${framework} widget bundle with panelsApiVersion and a valid mount`, async () => {
      const fixtureDir = path.join(root, framework)
      const outDir = await mkdtemp(path.join(tmpdir(), `panels-${framework}-`))
      try {
        const metaUrl = pathToFileURL(path.join(fixtureDir, "vite.config.ts")).href
        const config = await panelsConfig(metaUrl, {
          framework,
          entry: framework === "react" ? "index.tsx" : "index.ts",
          outDir,
          fileName: "bundle.js",
          minify: false,
        })
        await build({ ...config, configFile: false, root: fixtureDir, logLevel: "silent" })
        const bundlePath = path.join(outDir, "bundle.js")
        const code = await readFile(bundlePath, "utf8")
        expect(code.length).toBeGreaterThan(20)
        expect(code).toContain("panelsApiVersion")
        expect(code).toMatch(/export\s*\{/)

        process.env.CALL_VANILLA = framework === "vanilla" ? "1" : "0"
        const result = inspectBundle(bundlePath)
        expect(result.panelsApiVersion).toBe(1)
        expect(result.mountType).toBe("function")
        if (framework === "vanilla") {
          expect(result.text).toBe("Vanilla r1")
          expect(result.after).toBe("")
        }
      } finally {
        await rm(outDir, { recursive: true, force: true })
      }
    }, 60_000)
  }

  it("still injects panelsApiVersion when the identifier only appears in a string", async () => {
    const fixtureDir = path.join(root, "vanilla")
    const outDir = await mkdtemp(path.join(tmpdir(), "panels-inject-string-"))
    const tempEntry = path.join(fixtureDir, "string-mention.ts")
    try {
      await writeFile(
        tempEntry,
        `export const note = "panelsApiVersion";\nexport const mount = () => ({ destroy() {} })\n`,
      )
      const metaUrl = pathToFileURL(path.join(fixtureDir, "vite.config.ts")).href
      const config = await panelsConfig(metaUrl, {
        framework: "vanilla",
        entry: "string-mention.ts",
        outDir,
        fileName: "bundle.js",
      })
      await build({ ...config, configFile: false, root: fixtureDir, logLevel: "silent" })
      const bundlePath = path.join(outDir, "bundle.js")
      process.env.CALL_VANILLA = "0"
      const result = inspectBundle(bundlePath)
      expect(result.panelsApiVersion).toBe(1)
    } finally {
      await rm(tempEntry, { force: true })
      await rm(outDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("infers panelsApiVersion when the bundle does not export it", async () => {
    const fixtureDir = path.join(root, "vanilla")
    const outDir = await mkdtemp(path.join(tmpdir(), "panels-inject-"))
    const tempEntry = path.join(fixtureDir, "no-version.ts")
    try {
      await writeFile(tempEntry, `export const mount = () => ({ destroy() {} })\n`)
      const metaUrl = pathToFileURL(path.join(fixtureDir, "vite.config.ts")).href
      const config = await panelsConfig(metaUrl, {
        framework: "vanilla",
        entry: "no-version.ts",
        outDir,
        fileName: "bundle.js",
      })
      await build({ ...config, configFile: false, root: fixtureDir, logLevel: "silent" })
      const bundlePath = path.join(outDir, "bundle.js")
      const code = await readFile(bundlePath, "utf8")
      expect(code).toContain("panelsApiVersion")
      process.env.CALL_VANILLA = "0"
      const result = inspectBundle(bundlePath)
      expect(result.panelsApiVersion).toBe(1)
    } finally {
      await rm(tempEntry, { force: true })
      await rm(outDir, { recursive: true, force: true })
    }
  }, 60_000)
})
