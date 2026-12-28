<script lang="ts">
  import { onMount } from "svelte"
  import type { PanelsWidgetContext } from "@panels/sdk"

  let { ctx }: { ctx: PanelsWidgetContext } = $props()

  const buildTag = "PANELS_BUILD_REV"
  let telemetry = $state<Record<string, any>>({})
  let events = $state(0)
  let actionResult = $state("")
  let settingValue = $state<unknown>(undefined)
  let visible = $state(ctx.visibility)

  onMount(() => {
    const offVis = ctx.onVisibilityChange?.((v) => {
      visible = v
    })
    const off = ctx.transport.subscribe("telemetry", (payload) => {
      telemetry = payload as Record<string, any>
      events += 1
    })
    settingValue = ctx.settings.get("maxSpeed")
    return () => {
      off()
      offVis?.()
    }
  })

  async function triggerCalibrate() {
    try {
      const result = await ctx.transport.request<any>("/panels/v1/actions/calibrate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "svelte-widget", build: buildTag }),
      })
      actionResult = `calibrated #${result.count}`
      ctx.notifications.push(`Calibration complete (#${result.count})`)
    } catch (error) {
      actionResult = error instanceof Error ? error.message : String(error)
    }
  }
</script>

<div class="demo-svelte-widget" data-widget="demo-svelte" data-build-tag={buildTag}>
  <header>
    <strong>Svelte Telemetry</strong>
    <span class="pill">build {buildTag}</span>
  </header>
  <div class="rows">
    <div><span>Battery</span><b>{telemetry.battery ?? "—"}%</b></div>
    <div><span>Speed</span><b>{telemetry.speed ?? "—"}</b></div>
    <div><span>Revision</span><b>{telemetry.rev ?? "—"}</b></div>
    <div><span>Events</span><b>{events}</b></div>
    <div><span>Visible</span><b>{String(visible)}</b></div>
    <div><span>Latency</span><b>{ctx.globalSettings.latencyMode}</b></div>
    <div><span>Max speed</span><b>{String(settingValue ?? ctx.settings.get("maxSpeed"))}</b></div>
  </div>
  <button type="button" onclick={triggerCalibrate}>Calibrate</button>
  {#if actionResult}<small>{actionResult}</small>{/if}
</div>

<style>
  .demo-svelte-widget {
    display: flex;
    flex-direction: column;
    gap: 8px;
    height: 100%;
    padding: 10px;
    box-sizing: border-box;
    font-size: 0.82rem;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .pill {
    font-size: 0.68rem;
    padding: 2px 7px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--primary) 20%, transparent);
    color: var(--primary);
  }
  .rows {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px 10px;
  }
  .rows div {
    display: flex;
    justify-content: space-between;
    gap: 6px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 2px;
  }
  .rows span {
    color: var(--textMuted);
  }
  b {
    font-family: monospace;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  button {
    align-self: flex-start;
    padding: 0.35rem 0.7rem;
    border-radius: 0.4rem;
    border: 1px solid var(--borderStrong);
    background: var(--surfaceRaised);
    color: var(--text);
    cursor: pointer;
  }
  button:hover {
    background: var(--bgLight);
  }
  small {
    color: var(--textMuted);
  }
</style>
