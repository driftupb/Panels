<script lang="ts">
  import type { PanelsWidgetContext, DeclarativeWidgetConfig } from "@panels/sdk"

  let { ctx, config = {} }: { ctx: PanelsWidgetContext; config?: DeclarativeWidgetConfig } =
    $props()

  type Action = { label: string; topic?: string; payload?: unknown }
  const actions = $derived<Action[]>(
    Array.isArray(config.actions)
      ? (config.actions as Action[]).filter((a) => a && typeof a.label === "string")
      : [],
  )
  let lastResult = $state("")
  let busy = $state<string | null>(null)

  async function run(action: Action) {
    busy = action.label
    try {
      await ctx.transport.publish(action.topic ?? "command", action.payload ?? action.label)
      lastResult = `Sent ${action.label}`
      ctx.notifications.push(`Action: ${action.label}`)
    } catch (error) {
      lastResult = error instanceof Error ? error.message : String(error)
    } finally {
      busy = null
    }
  }
</script>

<div class="builtin-widget controls-widget" data-testid="controls-widget">
  <header class="widget-header">
    <strong>{(config.title as string) ?? "Controls"}</strong>
  </header>
  <div class="actions">
    {#each actions as action, index}
      <button
        type="button"
        data-testid="control-button-{index}"
        disabled={busy !== null}
        onclick={() => run(action)}
      >
        {action.label}
      </button>
    {/each}
    {#if actions.length === 0}
      <p class="notice">No actions configured</p>
    {/if}
  </div>
  {#if lastResult}<small data-testid="controls-result">{lastResult}</small>{/if}
</div>

<style>
  .builtin-widget {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    height: 100%;
    min-height: 0;
  }
  .controls-widget .widget-header {
    margin-bottom: 0;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    overflow: auto;
  }
  button {
    padding: 0.45rem 0.7rem;
    border-radius: 0.4rem;
    border: 1px solid var(--borderStrong);
    background: var(--surfaceRaised);
    color: var(--text);
    font: inherit;
    font-size: 0.8rem;
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    background: var(--bgLight);
    border-color: var(--primary);
  }
  small {
    color: var(--textMuted);
  }
</style>
