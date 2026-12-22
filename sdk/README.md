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
