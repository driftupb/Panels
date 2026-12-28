import { panelsConfig } from "@panels/sdk/vite"

export default panelsConfig(import.meta.url, {
  framework: "react",
  entry: "index.tsx",
  outDir: "../../public/assets",
  fileName: "react-widget.js",
  minify: false,
  emptyOutDir: false,
})
