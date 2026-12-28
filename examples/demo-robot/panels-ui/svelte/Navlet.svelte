<script lang="ts">
  import { onMount } from "svelte"
  import type { PanelsWidgetContext } from "@panels/sdk"

  let { ctx }: { ctx: PanelsWidgetContext } = $props()
  let telemetry = $state<Record<string, any>>({})

  onMount(() => {
    const off = ctx.transport.subscribe("telemetry", (payload) => {
      telemetry = payload as Record<string, any>
    })
    return off
  })
</script>

<div class="demo-navlet" data-navlet="demo-navlet">
  <span class="dot" class:on={telemetry.online !== false}></span>
  Demo Navlet · {telemetry.battery ?? "—"}% · {ctx.robotId}
</div>

<style>
  .demo-navlet {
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
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--textSubtle);
  }
  .dot.on {
    background: var(--success);
  }
</style>
