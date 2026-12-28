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
      "@panels/sdk": "../sdks/typescript/src/index.ts",
      "@panels/sdk/protocol": "../sdks/typescript/src/protocol.ts",
      "@panels/sdk/vite": "../sdks/typescript/src/vite.ts",
      "@panels/sdk/server": "../sdks/typescript/src/server.ts",
      "@panels/client": "../clients/typescript/src/index.ts",
    },
  },
}

export default config
