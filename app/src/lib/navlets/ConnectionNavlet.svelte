<script lang="ts">
  import { robotManager } from "$lib/robot/manager.svelte"
</script>

<div
  class="navlet connection-navlet"
  data-testid="connection-navlet"
  data-status={robotManager.status}
>
  <span class="dot" class:online={robotManager.status === "online"} class:offline={robotManager.offline}></span>
  <span class="name">{robotManager.activeProfile?.name ?? "No robot"}</span>
  <span class="status">
    {#if robotManager.offline}
      offline · cached
    {:else if robotManager.status === "online"}
      online
    {:else}
      {robotManager.status}
    {/if}
  </span>
</div>

<style>
  .connection-navlet {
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
  .dot.online {
    background: var(--success);
  }
  .dot.offline {
    background: var(--warning);
  }
  .status {
    color: var(--textMuted);
  }
</style>
