<script lang="ts">
  import type { PanelsWidgetContext, DeclarativeWidgetConfig } from "@panels/sdk"

  let { ctx, config = {} }: { ctx: PanelsWidgetContext; config?: DeclarativeWidgetConfig } =
    $props()

  const topic = $derived((config.topic as string) ?? "telemetry")
  const field = $derived((config.field as string) ?? "value")
  const maxSamples = $derived(Number(config.samples ?? 32))
  let samples = $state<number[]>([])
  let last = $state<number | null>(null)

  $effect(() => {
    samples = []
    last = null
    const off = ctx.transport.subscribe(topic, (payload) => {
      const value =
        payload && typeof payload === "object"
          ? Number((payload as Record<string, unknown>)[field])
          : Number(payload)
      if (!Number.isFinite(value)) return
      last = value
      samples = [...samples.slice(-(maxSamples - 1)), value]
    })
    return off
  })

  const minValue = $derived(
    config.min !== undefined ? Number(config.min) : samples.length ? Math.min(...samples) : 0,
  )
  const maxValue = $derived(
    config.max !== undefined ? Number(config.max) : samples.length ? Math.max(...samples) : 1,
  )
  const points = $derived.by(() => {
    if (samples.length === 0) return ""
    const span = Math.max(0.0001, maxValue - minValue)
    const step = samples.length > 1 ? 100 / (samples.length - 1) : 0
    return samples
      .map((v, i) => {
        const x = samples.length === 1 ? 100 : i * step
        const y = 38 - ((v - minValue) / span) * 34
        return `${x.toFixed(1)},${Math.max(2, Math.min(38, y)).toFixed(1)}`
      })
      .join(" ")
  })
</script>

<div class="builtin-widget plot-widget" data-testid="plot-widget" data-topic={topic}>
  <header class="widget-header">
    <strong>{(config.title as string) ?? "Live Plot"}</strong>
    <span class="value" data-testid="plot-value">
      {last === null ? "—" : last.toFixed(1)}{config.unit ? ` ${config.unit}` : ""}
    </span>
  </header>
  <svg class="plot" viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label="Live plot">
    <line x1="0" y1="20" x2="100" y2="20" class="grid" />
    {#if points}
      <polyline {points} />
    {/if}
  </svg>
  <div class="range"><span>{minValue.toFixed(1)}</span><span>{samples.length} samples</span><span>{maxValue.toFixed(1)}</span></div>
</div>

<style>
  .builtin-widget {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    height: 100%;
    min-height: 0;
  }
  .plot-widget .widget-header {
    margin-bottom: 0;
  }
  .value {
    font-family: monospace;
    font-size: 0.85rem;
    color: var(--accent);
  }
  .plot {
    flex: 1;
    min-height: 40px;
    width: 100%;
    border: 1px solid var(--border);
    border-radius: 0.4rem;
    background: var(--bgDark);
  }
  .grid {
    stroke: var(--border);
    stroke-width: 0.5;
    stroke-dasharray: 2 2;
  }
  polyline {
    fill: none;
    stroke: var(--accent);
    stroke-width: 1.5;
    vector-effect: non-scaling-stroke;
    stroke-linejoin: round;
  }
  .range {
    display: flex;
    justify-content: space-between;
    font-size: 0.65rem;
    color: var(--textSubtle);
    font-variant-numeric: tabular-nums;
  }
</style>
