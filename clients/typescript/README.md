# @panels/client (TypeScript)

Framework-agnostic Panels robot client extracted from the app's transport layer.
The Panels app consumes this package through thin re-exports in
`app/src/lib/transports/*`.

```ts
import { PanelsClient } from "@panels/client"

const client = new PanelsClient()
const probe = await client.probe("127.0.0.1:4100")
const info = await client.connect({ lastAddress: "127.0.0.1:4100" } as any, {})
const settings = await client.request("/panels/v1/settings")
const unsub = client.subscribe("telemetry", (payload) => console.log(payload))
await client.publish("command", { beep: true })
unsub()
await client.disconnect()
```

Features:

- `probe` / `connect` / `login` / `disconnect`, auth modes `none`, `key`, `account`
- concurrency limiter honoring `limits.maxConcurrentRequests` (`ConcurrencyLimiter`)
- request batching and deduplication (`RequestBatcher`), plus `batch: false`
  fallback with dedup and concurrency-limited individual dispatch
- WebSocket realtime channel with `client.context`, auth frame, reconnect and
  automatic polling fallback when `capabilities.ws === false`
- asset fetch with auth only on same-origin URLs (never leaked to external `assetsBaseUrl`)
- typed errors: `AuthError`, `HttpError`, `NetworkError`, `RequestTimeoutError`,
  `BatchRequestError`

`PanelsClient` is also exported under its app-facing alias `HttpTransport`.

Tests: `bun run test:client:ts` (or `bun run test:unit` together with the app suite).
