<script lang="ts">
  import "./global.css"
  import { onMount } from "svelte"
  import NotificationsUi from "$lib/NotificationsUI.svelte"
  import { robotManager } from "$lib/robot/manager.svelte"

  let { children }: { children?: import("svelte").Snippet } = $props()

  onMount(() => {
    void robotManager.init()
    window.addEventListener("pagehide", () => robotManager.dispose(), { once: true })
  })
</script>

<NotificationsUi />
{@render children?.()}
