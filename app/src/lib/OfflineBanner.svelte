<script lang="ts">
  import { robotManager } from "$lib/robot/manager.svelte"
</script>

{#if robotManager.offline}
  <div class="offline-banner" role="status" data-testid="offline-banner">
    <span>
      Offline — viewing cached dashboard for <strong>{robotManager.activeProfile?.name}</strong>
      {#if robotManager.manifest}· assets {robotManager.manifest.assetsVersion}{/if}
    </span>
    <button
      type="button"
      disabled={robotManager.busy}
      data-testid="offline-reconnect"
      onclick={() => robotManager.retryConnection()}
    >
      {robotManager.busy ? "Reconnecting…" : "Reconnect"}
    </button>
  </div>
{/if}

<style>
  .offline-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    margin: var(--gutter);
    margin-bottom: 0;
    padding: 0.4rem 0.7rem;
    border: 1px solid var(--warning);
    border-radius: 0.45rem;
    background: color-mix(in srgb, var(--warning) 12%, var(--bgMedium));
    color: var(--textWarn);
    font-size: 0.78rem;
  }
  button {
    padding: 0.25rem 0.6rem;
    border-radius: 0.35rem;
    border: 1px solid var(--warning);
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    background: color-mix(in srgb, var(--warning) 20%, transparent);
  }
</style>
