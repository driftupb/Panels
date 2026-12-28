# Generic Panels SDK & Protocol

`@panels/sdk` is the contract between Panels and any robot:

- Runtime helpers: `PANELS_API_VERSION`, `defineWidget()`, `defineMounts()`
- Protocol types: `RobotInfo`, `RobotManifest`, `SettingsSchema`, `TemplateDef`, `ClientContext`, `WsFrame`, `Transports`
- Validators: `validateInfo`, `validateManifest`, `validateSettingsSchema`, `validateDeclarativeConfig`, `validateWsFrame`, `validateBatchRequest/Response`
- Build helper: `panelsConfig(metaUrl, { framework: 'svelte' | 'react' | 'vanilla' })` from `@panels/sdk/vite`

A widget bundle is a self-contained ESM file with `panelsApiVersion` (injected by `panelsConfig`) and a mount export:

```ts
// index.ts (vanilla)
import { defineWidget, type PanelsWidgetContext } from "@panels/sdk"

export const panelsApiVersion = 1
export const mount = defineWidget((target: HTMLElement, ctx: PanelsWidgetContext) => {
  const off = ctx.transport.subscribe("telemetry", (payload) => {
    target.textContent = JSON.stringify(payload)
  })
  return { destroy: () => off() }
}).mount
```

```ts
// vite.config.ts
import { panelsConfig } from "@panels/sdk/vite"
export default panelsConfig(import.meta.url, { framework: "svelte" })
```

Manifests reference the output bundle as `/panels/v1/assets/<name>.js` with a `mountName`
(defaults to `mount`); small bundles or external bundles can be served via `assetsBaseUrl`.

Every widget/navlet receives `PanelsWidgetContext`:

| Field | Purpose |
| --- | --- |
| `transport.request` / `fetchBatched` / `subscribe` / `publish` | Auth-aware, concurrency-limited robot RPC + realtime topics |
| `settings.get/set/all/schema` | Reactive schema-driven robot settings |
| `globalSettings.theme/latencyMode/maxTelemetryHz/streamQuality` | Reactive global Panels settings |
| `input.state/subscribe/latest` | Unified Gamepad + Nintendo Switch Joy-Con/Pro API |
| `notifications.push` | Toast/history notification |
| `visibility` / `onVisibilityChange` | Reactive visibility; hidden/off-workspace widgets pause subscriptions |

The host exposes `globalThis.__PANELS_RUNTIME__` for framework-agnostic mounting and
inherits all Panels CSS tokens (`--bgDark`, `--bgMedium`, `--bgLight`, `--surfaceRaised`,
`--border`, `--text`, `--textMuted`, `--primary`, `--accent`, plus `--bg*`/`--text*` aliases).

## Robot server SDK (`@panels/sdk/server`)

The same package ships a robot-side server runtime for full-tier and
constrained robots.

```ts
import { startPanelsNodeServer } from "@panels/sdk/server/node"

const server = await startPanelsNodeServer({
  host: "127.0.0.1",
  port: 4100,
  info,       // robot info object or () => info
  manifest,   // manifest object or () => manifest
  settings: { values: { enabled: true } },
  assets: {
    "icon.svg": { content: "<svg/>", contentType: "image/svg+xml", kind: "icon", etag: '"icon-1"' },
  },
  topics: { telemetry: () => ({ battery: 90 }) },
  routes: [{ path: "/panels/v1/status", method: "GET", handler: () => ({ status: 200, body: { ok: true } }) }],
  onPublish: (topic, payload) => console.log("publish", topic, payload),
  discovery: { port: 47777 },
})
```

- `PanelsRobot` (`@panels/sdk/server`) is the transport-neutral core built on
  Web `Request`/`Response`: `/panels/v1/info`, `/manifest`, ETag/gzip/brotli
  assets, `/settings` GET/PATCH, `/batch`, `/poll`, `/publish`, `/auth/login`,
  routes, stats, WebSocket session/auth/context/events, and `buildBeacon`.
- `startPanelsNodeServer` (`@panels/sdk/server/node`) binds a Node HTTP server,
  attaches `ws` WebSocket upgrades, zlib compression, and the UDP discovery
  beacon loop.
- `examples/demo-robot/server.mjs` and `examples/mcu-robot/server.mjs` are
  implemented on this SDK and share the golden wire fixtures in
  `protocol/fixtures.json`.

Run `bun run test:sdk` for protocol/validation, fixture conformance, server SDK
and Vite bundle build tests.

