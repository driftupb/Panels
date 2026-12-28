/**
 * TypeScript interop driver using @panels/client against a running example robot.
 * Usage: bun examples/interop/drive.ts --url http://127.0.0.1:PORT [--key K] [--username U --password P]
 */
import { AuthError, PanelsClient } from "../../clients/typescript/src/index.ts"

interface Options {
  url: string
  key?: string
  username?: string
  password?: string
}

function parseArgs(argv: string[]): Options {
  const options: Partial<Options> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--url") options.url = argv[++i]
    else if (arg === "--key") options.key = argv[++i]
    else if (arg === "--username") options.username = argv[++i]
    else if (arg === "--password") options.password = argv[++i]
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!options.url) throw new Error("--url is required")
  return options as Options
}

function canonical(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(",")}}`
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const client = new PanelsClient({ probeTimeoutMs: 3000, requestTimeoutMs: 8000 })
  const profile = { lastAddress: options.url } as any

  const probe = await client.probe(options.url)
  assert(probe, `probe failed for ${options.url}`)
  let credentials: any = options.key ? { key: options.key } : {}
  let info
  try {
    info = await client.connect(profile, credentials)
  } catch (error) {
    if (error instanceof AuthError && error.kind === "account" && options.username && options.password) {
      const login = await client.login(options.username, options.password)
      credentials = { token: login.token }
      info = await client.connect(profile, credentials)
    } else {
      throw error
    }
  }
  assert(info.id, "missing robot id")

  const manifest = await client.request<any>("/panels/v1/manifest", { method: "GET" })
  assert(manifest.assetsVersion === info.assetsVersion, "manifest assetsVersion mismatch")

  const settings = await client.request<Record<string, unknown>>("/panels/v1/settings", { method: "GET" })
  assert(settings && typeof settings === "object", "settings response is not an object")
  const fields: any[] = (manifest.settingsSchema?.sections ?? []).flatMap((s: any) => s.fields ?? [])
  const stringField = fields.find((f) => f.type === "string")
  let patchedKey: string | null = null
  if (stringField) {
    const key = stringField.key as string
    patchedKey = key
    const original = settings[key]
    const updated = await client.request<Record<string, unknown>>("/panels/v1/settings", {
      method: "PATCH",
      body: JSON.stringify({ [key]: "interop-check" }),
    })
    assert(updated[key] === "interop-check", `settings patch did not apply ${key}`)
    if (original !== undefined) {
      await client.request("/panels/v1/settings", {
        method: "PATCH",
        body: JSON.stringify({ [key]: original }),
      })
    }
  }

  const assets: any[] = manifest.assets ?? []
  const icon = assets.find((a) => a.kind === "icon") ?? assets[0]
  assert(icon, "manifest has no assets to fetch")
  const asset = await client.fetchAsset(icon.path)
  assert(asset.status === 200, `asset fetch failed with ${asset.status}`)
  const bytes = new Uint8Array(await asset.arrayBuffer())
  assert(bytes.length > 0, "asset body was empty")
  const etag = asset.headers.get("etag")
  let notModified = false
  if (etag) {
    const cached = await client.fetchAsset(icon.path, { headers: { "if-none-match": etag } })
    assert(cached.status === 304, `expected 304 for matching ETag, got ${cached.status}`)
    notModified = true
  }

  // Batch (or dedup + concurrency-limited fallback when capabilities.batch=false).
  const batchSettings = await client.fetchBatched<Record<string, unknown>>({
    path: "/panels/v1/settings",
    method: "GET",
  })
  assert(canonical(batchSettings) === canonical(settings), "batched settings mismatch")

  const widgets: any[] = manifest.widgets ?? []
  const widget = widgets.find((w) => typeof w.config?.topic === "string") ?? widgets.find((w) => w.topics?.length)
  const topic: string = widget?.config?.topic ?? widget?.topics?.[0] ?? "telemetry"
  let received: unknown = undefined
  let resolvePayload: ((value: unknown) => void) | undefined
  const payloadPromise = new Promise<unknown>((resolve) => {
    resolvePayload = resolve
  })
  const unsubscribe = client.subscribe(topic, (payload) => {
    received = payload
    resolvePayload?.(payload)
  })
  client.syncClientContext({ latencyMode: "full", visibleWidgets: [], activeTopics: [topic] })
  await Promise.race([
    payloadPromise,
    sleep(6000).then(() => {
      throw new Error(`no polled/WebSocket payload received for topic ${topic}`)
    }),
  ])
  assert(received !== undefined, "subscription received no data")
  assert(client.diagnostics().activeTopics.includes(topic), "activeTopics not updated")

  await client.publish("command", { beep: true })
  await sleep(150)
  unsubscribe()
  await client.disconnect()

  console.log(
    JSON.stringify({
      client: "typescript",
      url: options.url,
      id: info.id,
      ws: info.capabilities.ws,
      batch: info.capabilities.batch,
      topic,
      patchedKey,
      etag: notModified,
    }),
  )
}

main().catch((error) => {
  console.error(`TS interop driver failed: ${error?.stack ?? error}`)
  process.exit(1)
})
