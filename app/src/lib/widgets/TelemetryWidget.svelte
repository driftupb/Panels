<script lang="ts">
  import type { PanelsWidgetContext } from "@panels/sdk"
  import type { DeclarativeWidgetConfig } from "@panels/sdk"

  let { ctx, config = {} }: { ctx: PanelsWidgetContext; config?: DeclarativeWidgetConfig } =
    $props()

  let data = $state<Record<string, any>>({})
  let batchData = $state<Record<string, any> | null>(null)
  const topic = $derived(
    (config.topic as string) ?? (Array.isArray(config.topics) ? (config.topics[0] as string) : undefined) ?? "telemetry",
  )

  $effect(() => {
    const off = ctx.transport.subscribe(topic, (payload) => {
      data = payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, any>)
        : { value: payload }
    })
    return off
  })

  // Optional batched fetch: multiple widgets sharing the same batchPath coalesce into one request.
  $effect(() => {
    const batchPath = config.batchPath
    if (typeof batchPath !== "string" || !batchPath) return
    let cancelled = false
    ctx.transport
      .fetchBatched<Record<string, any>>({ path: batchPath })
      .then((result) => {
        if (!cancelled && result && typeof result === "object") batchData = result
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  })

  function valueFor(key: string): unknown {
    return data[key] ?? batchData?.[key]
  }

  const metrics = $derived.by<{ key: string; label?: string; unit?: string }[]>(() => {
    if (Array.isArray(config.metrics)) {
      return (config.metrics as { key: string; label?: string; unit?: string }[]).filter(
        (m) => m && typeof m.key === "string",
      )
    }
    return Object.keys(data)
      .filter((k) => k !== "ts" && k !== "online")
      .map((key) => ({ key, label: key }))
  })

  function display(value: unknown): string {
    if (value === null || value === undefined) return "—"
    if (typeof value === "boolean") return value ? "on" : "off"
    if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2)
    if (typeof value === "object") return JSON.stringify(value)
    return String(value)
  }
</script>

<div class="builtin-widget telemetry-widget mcu-widget" data-testid="telemetry-widget" data-topic={topic}>
  <header class="widget-header">
    <strong>{(config.title as string) ?? "Telemetry"}</strong>
    <span class="live" class:on={ctx.visibility}>{ctx.visibility ? "live" : "paused"}</span>
  </header>
  <div class="metrics">
    {#each metrics as metric}
      <div class="metric" data-metric={metric.key}>
        <span class="label">{metric.label ?? metric.key}</span>
        <strong>
          {display(valueFor(metric.key))}{#if metric.unit && valueFor(metric.key) !== undefined && valueFor(metric.key) !== null}<small>{metric.unit}</small>{/if}
        </strong>
      </div>
    {/each}
    {#if metrics.length === 0}
      <p class="empty">Waiting for {topic}…</p>
    {/if}
  </div>
</div>

<style>
  .builtin-widget {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    height: 100%;
    min-height: 0;
  }
  .telemetry-widget .widget-header {
    margin-bottom: 0;
  }
  .live {
    font-size: 0.68rem;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--bgLight);
    color: var(--textMuted);
  }
  .live.on {
    color: var(--textOk);
  }
  .metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(88px, 1fr));
    gap: 0.4rem;
    overflow: auto;
  }
  .metric {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 0.4rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: 0.4rem;
    background: var(--bgDark);
    min-width: 0;
  }
  .label {
    font-size: 0.7rem;
    color: var(--textMuted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .metric strong {
    font-family: monospace;
    font-size: 0.95rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .metric small {
    margin-left: 2px;
    font-size: 0.68rem;
    color: var(--textMuted);
  }
  .empty {
    margin: 0;
    color: var(--textMuted);
    font-size: 0.8rem;
  }
</style>
