<script lang="ts">
  import type { PanelsWidgetContext, DeclarativeWidgetConfig } from "@panels/sdk"

  let { ctx, config = {} }: { ctx: PanelsWidgetContext; config?: DeclarativeWidgetConfig } =
    $props()

  const topic = $derived((config.topic as string) ?? "telemetry")
  const field = $derived((config.field as string) ?? "value")
  let value = $state<unknown>(undefined)

  $effect(() => {
    const off = ctx.transport.subscribe(topic, (payload) => {
      if (payload && typeof payload === "object") {
        value = (payload as Record<string, unknown>)[field]
      } else {
        value = payload
      }
    })
    return off
  })

  const display = $derived.by(() => {
    if (value === null || value === undefined) return "—"
    if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2)
    return String(value)
  })
</script>

<div class="navlet badge-navlet" data-testid="badge-navlet">
  <span class="label">{(config.label as string) ?? (config.title as string) ?? field}</span>
  <strong data-testid="badge-value">{display}{config.unit ? ` ${config.unit}` : ""}</strong>
</div>

<style>
  .badge-navlet {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--bgDark);
    font-size: 0.75rem;
    white-space: nowrap;
  }
  .label {
    color: var(--textMuted);
  }
  strong {
    font-family: monospace;
    font-weight: 600;
  }
</style>
