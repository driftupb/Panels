import { fileURLToPath } from "node:url"
import path from "node:path"
import type { Plugin, UserConfig } from "vite"
import { PANELS_API_VERSION } from "./types.ts"

export type PanelsFramework = "svelte" | "react" | "vanilla"

export interface PanelsViteOptions {
  framework: PanelsFramework
  /** Entry module. Relative to `metaUrl`; defaults to `index.ts`. */
  entry?: string
  /** Output directory. Relative to `metaUrl`; defaults to `../public/assets`. */
  outDir?: string
  /** Output file name, defaults to `bundle.js`. */
  fileName?: string
  /** Disable minification (useful for debugging or hot-reload token injection). */
  minify?: boolean
  /** Extra Vite defines. */
  define?: Record<string, unknown>
  /** Clear the output directory before building (default true). */
  emptyOutDir?: boolean
}

function panelsVersionPlugin(): Plugin {
  return {
    name: "panels-api-version",
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type !== "chunk" || !file.isEntry) continue
        const exportsVersion =
          /\bexport\s*(?:\{[^}]*\bpanelsApiVersion\b[^}]*\}|(?:const|let|var|function|class)\s+panelsApiVersion\b)/s.test(
            file.code,
          )
        if (!exportsVersion) {
          file.code += `\nexport const panelsApiVersion = ${PANELS_API_VERSION};\n`
        }
      }
    },
  }
}

/**
 * Build helper for `@panels/sdk` widget/navlet bundles.
 *
 * Usage in a widget project's `vite.config.ts`:
 * ```ts
 * import { panelsConfig } from "@panels/sdk/vite"
 * export default panelsConfig(import.meta.url, { framework: "svelte" })
 * ```
 */
export async function panelsConfig(
  metaUrl: string,
  options: PanelsViteOptions,
): Promise<UserConfig> {
  const here = path.dirname(fileURLToPath(metaUrl))
  const entry = path.resolve(here, options.entry ?? "index.ts")
  const outDir = path.resolve(here, options.outDir ?? "../public/assets")
  const fileName = options.fileName ?? "bundle.js"

  const plugins: Plugin[] = [panelsVersionPlugin()]

  if (options.framework === "svelte") {
    const { svelte } = await import("@sveltejs/vite-plugin-svelte")
    plugins.unshift(svelte())
  } else if (options.framework === "react") {
    const mod = await import("@vitejs/plugin-react")
    const react = (mod as { default?: () => Plugin }).default ?? (mod as unknown as () => Plugin)
    plugins.unshift(react())
  }

  return {
    plugins,
    define: {
      __PANELS_API_VERSION__: JSON.stringify(PANELS_API_VERSION),
      "process.env.NODE_ENV": JSON.stringify("production"),
      ...options.define,
    },
    build: {
      outDir,
      emptyOutDir: options.emptyOutDir ?? true,
      minify: options.minify ?? false,
      sourcemap: false,
      lib: {
        entry,
        formats: ["es"],
        fileName: () => fileName,
      },
      rollupOptions: {
        output: {
          entryFileNames: fileName,
          assetFileNames: "[name][extname]",
        },
      },
    },
  }
}

export default panelsConfig
