<script lang="ts">
  import type { Component } from "svelte"
  import { onDestroy } from "svelte"
  import type { DashboardComponent } from "$lib/types"
  import { getBuiltinComponent } from "$lib/widgets/registry.svelte"
  import { createWidgetContext } from "$lib/robot/widget-context.svelte"
  import { robotManager } from "$lib/robot/manager.svelte"
  import { mountWidgetModule } from "$lib/host/plugin-host"

  let {
    entry,
    visible = true,
  }: {
    entry: DashboardComponent
    visible?: boolean
  } = $props()

  const { context, runtime } = createWidgetContext(
    robotManager.activeProfile?.id ?? "offline",
    entry.id,
    visible,
  )

  let target = $state<HTMLElement>()
  let mountError = $state<string | null>(null)
  let mounting = $state(false)

  const builtinComponent = $derived<Component<any> | undefined>(
    entry.component ?? getBuiltinComponent(entry.type, entry.builtin),
  )

  $effect(() => {
    runtime.setVisibility(visible)
  })

  onDestroy(() => runtime.dispose())

  // Mount custom ESM bundles with a fresh context and clean teardown.
  $effect(() => {
    if (!entry.custom || !target) return
    let cancelled = false
    let cleanup: (() => void) | null = null
    mounting = true
    mountError = null
    const custom = entry.custom
    ;(async () => {
      try {
        const url = await robotManager.getAssetUrl(custom.entry)
        if (cancelled) return
        const mounted = await mountWidgetModule(url, custom.mountName, target!, context)
        if (cancelled) {
          mounted.destroy()
          return
        }
        cleanup = () => mounted.destroy()
      } catch (error) {
        if (!cancelled) mountError = error instanceof Error ? error.message : String(error)
      } finally {
        if (!cancelled) mounting = false
      }
    })()
    return () => {
      cancelled = true
      cleanup?.()
      cleanup = null
    }
  })
</script>

{#if entry.custom}
  <div class="custom-host" data-custom-widget={entry.id}>
    {#if mountError}
      <p class="notice error">Widget failed to load: {mountError}</p>
    {:else if mounting}
      <p class="notice">Loading {entry.name}…</p>
    {/if}
    <div class="custom-target" bind:this={target}></div>
  </div>
{:else if builtinComponent}
  {@const Comp = builtinComponent}
  <Comp ctx={context} config={entry.builtinConfig ?? {}} />
{:else}
  <p class="notice warning">No renderer for {entry.name}</p>
{/if}

<style>
  .custom-host,
  .custom-target {
    height: 100%;
    min-height: 0;
  }
  .custom-target {
    display: contents;
  }
  :global(.custom-target > *) {
    height: 100%;
  }
</style>
