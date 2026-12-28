import { panelsConfig } from "@panels/sdk/vite"

export default panelsConfig(import.meta.url, {
  framework: "svelte",
  entry: "index.ts",
  outDir: "../../public/assets",
  fileName: "svelte-widget.js",
  minify: false,
  emptyOutDir: false,
})
