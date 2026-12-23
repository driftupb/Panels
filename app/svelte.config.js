import adapter from "@sveltejs/adapter-static"
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte"

/** @type {import('@sveltejs/kit').Config} */
const config = {
  preprocess: vitePreprocess(),
  kit: {
    adapter: adapter({
      pages: "build",
      assets: "build",
      fallback: "index.html",
      precompress: false,
      strict: true,
    }),
    alias: {
      "@panels/sdk": "../sdk/src/index.ts",
      "@panels/sdk/protocol": "../sdk/src/protocol.ts",
      "@panels/sdk/vite": "../sdk/src/vite.ts",
    },
  },
}

export default config
