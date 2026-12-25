<script lang="ts">
  import { getComponent } from "$lib/widgets/registry.svelte"
  import DynamicWidget from "$lib/host/DynamicWidget.svelte"
  import { robotManager } from "$lib/robot/manager.svelte"

  let { widgetID }: { widgetID: string } = $props()
  const entry = $derived(getComponent(widgetID, "navlet"))
  const generation = $derived(robotManager.assetGeneration)
</script>

{#if entry}
  {#key `${widgetID}:${generation}`}
    <DynamicWidget {entry} visible={true} />
  {/key}
{/if}
