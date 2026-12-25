<script lang="ts">
  import { onDestroy } from "svelte"
  import type { PanelsWidgetContext } from "@panels/sdk"
  import { getComponent } from "$lib/widgets/registry.svelte"
  import DynamicWidget from "$lib/host/DynamicWidget.svelte"
  import { robotManager } from "$lib/robot/manager.svelte"

  let { widgetID, visible = true }: { widgetID: string; visible?: boolean } = $props()
  const entry = $derived(getComponent(widgetID, "widget"))
  const generation = $derived(robotManager.assetGeneration)
</script>

{#if entry}
  {#key `${widgetID}:${generation}`}
    <DynamicWidget {entry} {visible} />
  {/key}
{:else}
  <p class="notice warning">Unknown widget: {widgetID}</p>
{/if}

<style>
  .notice {
    margin: 0.5rem;
  }
</style>
