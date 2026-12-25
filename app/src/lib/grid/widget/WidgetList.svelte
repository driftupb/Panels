<script lang="ts">
  import PreviewCard from "$lib/ui/PreviewCard.svelte"
  import PreviewBox from "../PreviewBox.svelte"
  import WidgetContent from "../WidgetContent.svelte"
  import { getComponents } from "$lib/widgets/registry.svelte"

  let {
    onpick,
    close,
  }: {
    onpick: (id: string) => void
    close: () => void
  } = $props()

  const widgets = $derived(getComponents("widget"))
</script>

<div class="chooser">
  <h3>Widgets</h3>
  <div class="grid">
    {#each widgets as w (w.id)}
      <PreviewCard
        lazy
        name={w.name}
        frame="104px"
        detail="{w.builtin ? 'Built-in' : 'Robot widget'} · min {w.minW ?? 1}&nbsp;×&nbsp;{w.minH ?? 1}"
        onclick={() => {
          close()
          onpick(w.id)
        }}
      >
        <PreviewBox scale={0.5} width="100%" height="104px">
          <WidgetContent widgetID={w.id} visible={false} />
        </PreviewBox>
      </PreviewCard>
    {/each}
  </div>
</div>

<style>
  .chooser {
    width: min(560px, calc(100vw - 32px));
    max-height: min(72vh, 620px);
    overflow-y: auto;
    padding: 0.5rem;
    display: grid;
    gap: 0.9rem;
  }
  h3 {
    margin: 0 0 0.4rem;
    padding: 0 0.15rem;
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--textMuted);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: 0.5rem;
  }
</style>
