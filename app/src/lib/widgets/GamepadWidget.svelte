<script lang="ts">
  import type { PanelsWidgetContext } from "@panels/sdk"

  let { ctx }: { ctx: PanelsWidgetContext } = $props()
  const state = $derived(ctx.input.state)
  const pressed = $derived(
    Object.entries(state.buttons)
      .filter(([, value]) => value)
      .map(([key]) => key),
  )
</script>

<div class="builtin-widget gamepad-widget" data-testid="gamepad-widget">
  <header class="widget-header">
    <strong>Controller</strong>
    <span class="badge" class:on={state.connected} data-testid="gamepad-status">
      {state.connected ? `Connected · ${state.source}` : "No controller"}
    </span>
  </header>
  <div class="id" data-testid="gamepad-id">{state.id}</div>
  <div class="axes">
    <div><span>Left</span><b>{state.axes.leftX.toFixed(2)}, {state.axes.leftY.toFixed(2)}</b></div>
    <div><span>Right</span><b>{state.axes.rightX.toFixed(2)}, {state.axes.rightY.toFixed(2)}</b></div>
    <div><span>Triggers</span><b>L {state.axes.l2.toFixed(2)} · R {state.axes.r2.toFixed(2)}</b></div>
  </div>
  <div class="buttons" data-testid="gamepad-buttons">
    {#if pressed.length === 0}
      <span class="muted">No buttons pressed</span>
    {:else}
      {#each pressed as button}
        <span class="key active">{button}</span>
      {/each}
    {/if}
  </div>
  <div class="mapping">
    Switch Joy-Con/Pro and standard Gamepads are normalized to A/B/X/Y, LB/RB, LT/RT and D-pad.
  </div>
</div>

<style>
  .builtin-widget {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    height: 100%;
    font-size: 0.8rem;
    min-height: 0;
    overflow: auto;
  }
  .gamepad-widget .widget-header {
    margin-bottom: 0;
  }
  .badge {
    font-size: 0.68rem;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--bgLight);
    color: var(--textMuted);
  }
  .badge.on {
    color: var(--textOk);
  }
  .id {
    font-family: monospace;
    font-size: 0.72rem;
    color: var(--textMuted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .axes {
    display: grid;
    gap: 3px;
  }
  .axes div {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    border-bottom: 1px solid var(--border);
    padding-bottom: 2px;
  }
  .axes span {
    color: var(--textMuted);
  }
  b {
    font-family: monospace;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    min-height: 1.4rem;
  }
  .key {
    padding: 1px 6px;
    border-radius: 0.3rem;
    border: 1px solid var(--borderStrong);
    font-family: monospace;
    font-size: 0.7rem;
  }
  .key.active {
    background: var(--primary);
    color: var(--bgDark);
    border-color: var(--primary);
  }
  .muted {
    color: var(--textSubtle);
    font-size: 0.72rem;
  }
  .mapping {
    font-size: 0.7rem;
    color: var(--textMuted);
    line-height: 1.35;
  }
</style>
