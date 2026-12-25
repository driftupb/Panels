<script lang="ts">
  import type { PanelsWidgetContext, DeclarativeWidgetConfig } from "@panels/sdk"

  let { ctx, config = {} }: { ctx: PanelsWidgetContext; config?: DeclarativeWidgetConfig } =
    $props()

  const topic = $derived((config.topic as string) ?? "panels.logs")
  let lines = $state<{ level?: string; message: string; ts?: number }[]>([])

  function normalize(payload: unknown) {
    if (Array.isArray(payload)) {
      return payload.map((entry) =>
        typeof entry === "string"
          ? { message: entry }
          : {
              level: String((entry as any)?.level ?? "info"),
              message: String((entry as any)?.message ?? JSON.stringify(entry)),
              ts: Number((entry as any)?.ts ?? 0),
            },
      )
    }
    if (payload && typeof payload === "object") {
      const p = payload as any
      return [{ level: String(p.level ?? "info"), message: String(p.message ?? JSON.stringify(p)), ts: Number(p.ts ?? 0) }]
    }
    return [{ message: String(payload) }]
  }

  $effect(() => {
    const off = ctx.transport.subscribe(topic, (payload) => {
      lines = normalize(payload).slice(-100)
    })
    return off
  })
</script>

<div class="builtin-widget logs-widget" data-testid="logs-widget">
  <header class="widget-header">
    <strong>{(config.title as string) ?? "Logs"}</strong>
    <span class="count">{lines.length} lines</span>
  </header>
  <div class="log-list" data-testid="logs-list">
    {#each lines as line, index}
      <div class="line level-{line.level ?? 'info'}">
        {#if line.ts}<time>{new Date(line.ts).toLocaleTimeString()}</time>{/if}
        {#if line.level}<b>{line.level}</b>{/if}
        <span>{line.message}</span>
      </div>
    {/each}
    {#if lines.length === 0}<p class="empty">No log entries yet</p>{/if}
  </div>
</div>

<style>
  .builtin-widget {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    height: 100%;
    min-height: 0;
  }
  .logs-widget .widget-header {
    margin-bottom: 0;
  }
  .count {
    font-size: 0.7rem;
    color: var(--textMuted);
  }
  .log-list {
    flex: 1;
    min-height: 0;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 0.4rem;
    background: var(--bgDark);
    padding: 0.3rem 0.45rem;
    font-family: monospace;
    font-size: 0.72rem;
    line-height: 1.45;
  }
  .line {
    display: flex;
    gap: 0.4rem;
    border-bottom: 1px solid color-mix(in srgb, var(--border) 45%, transparent);
    padding: 1px 0;
  }
  time {
    color: var(--textSubtle);
    flex: none;
  }
  b {
    color: var(--accent);
    font-weight: 500;
    flex: none;
  }
  .level-error b {
    color: var(--danger);
  }
  .level-warn b,
  .level-warning b {
    color: var(--warning);
  }
  .empty {
    margin: 0;
    color: var(--textSubtle);
  }
</style>
