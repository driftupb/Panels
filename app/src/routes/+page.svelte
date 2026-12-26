<script lang="ts">
  import Portal from "svelte-portal"
  import Topbar from "$lib/Topbar.svelte"
  import Layout from "$lib/grid/Layout.svelte"
  import RobotPicker from "$lib/RobotPicker.svelte"
  import AuthModal from "$lib/AuthModal.svelte"
  import SettingsOverlay from "$lib/SettingsOverlay.svelte"
  import OfflineBanner from "$lib/OfflineBanner.svelte"
  import AllNotifications from "$lib/AllNotifications.svelte"
  import IconGearSixRegular from "phosphor-icons-svelte/IconGearSixRegular.svelte"
  import { manager } from "$lib/grid/widgets.svelte"
  import { robotManager } from "$lib/robot/manager.svelte"
  import { ui } from "$lib/ui.svelte"

  const ready = $derived(robotManager.ready)
</script>

{#if ready}
  <section class="app">
    <Topbar manager={manager.manager} />
    <OfflineBanner />
    <Layout bind:manager={manager.manager} enableInteractions={true} />
  </section>
{:else}
  <section class="landing">
    <header class="landing-header">
      <div class="brand">
        <span class="logo" aria-hidden="true">◆</span>
        <strong>Generic Panels</strong>
      </div>
      <div class="landing-actions">
        <button
          class="icon-btn"
          type="button"
          aria-label="Settings"
          data-testid="settings-button"
          onclick={() => (ui.settingsOpen = true)}
        >
          <IconGearSixRegular />
        </button>
      </div>
    </header>
    {#if robotManager.status === "connecting"}
      <p class="connecting" data-testid="connecting-indicator">Connecting to robot…</p>
    {/if}
    <RobotPicker />
  </section>
{/if}

{#if ready && ui.pickerOpen}
  <Portal>
    <div class="modal-backdrop" role="presentation" onclick={() => (ui.pickerOpen = false)}></div>
    <div class="picker-modal" role="dialog" aria-modal="true" aria-label="Switch robot">
      <header>
        <h2>Robots</h2>
        <button class="close" type="button" aria-label="Close" onclick={() => (ui.pickerOpen = false)}>✕</button>
      </header>
      <div class="picker-modal-body">
        <RobotPicker modal />
      </div>
    </div>
  </Portal>
{/if}

{#if ui.notificationsOpen}
  <Portal>
    <div class="modal-backdrop" role="presentation" onclick={() => (ui.notificationsOpen = false)}></div>
    <div class="notifications-modal" role="dialog" aria-modal="true" aria-label="Notifications">
      <header>
        <h2>Notifications</h2>
        <button class="close" type="button" aria-label="Close" onclick={() => (ui.notificationsOpen = false)}>✕</button>
      </header>
      <div class="notifications-body">
        <AllNotifications />
      </div>
    </div>
  </Portal>
{/if}

<SettingsOverlay show={ui.settingsOpen} onclose={() => (ui.settingsOpen = false)} />
<AuthModal />

<style>
  .app {
    overflow: hidden;
    width: 100vw;
    height: 100vh;
    display: flex;
    flex-direction: column;
  }
  .landing {
    min-height: 100vh;
    padding-bottom: 2rem;
    overflow: auto;
  }
  .landing-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.9rem 1rem;
    margin: var(--gutter);
    border: 1px solid var(--border);
    border-radius: 0.55rem;
    background: var(--bgMedium);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .logo {
    color: var(--primary);
    font-size: 1.1rem;
  }
  .icon-btn {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    padding: 0;
    border: 0;
    border-radius: 0.4rem;
    background: transparent;
    color: var(--textMuted);
    cursor: pointer;
    font-size: 1.1rem;
  }
  .icon-btn:hover {
    background: var(--bgLight);
    color: var(--text);
  }
  .connecting {
    margin: 0.5rem auto 0;
    width: min(760px, 100%);
    padding: 0 1rem;
    color: var(--textMuted);
    font-size: 0.82rem;
  }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 900;
    background: rgba(0, 0, 0, 0.55);
  }
  .picker-modal,
  .notifications-modal {
    position: fixed;
    z-index: 901;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    background: var(--bgMedium);
    border: 1px solid var(--borderStrong);
    border-radius: 0.75rem;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
    width: min(820px, calc(100vw - 32px));
    max-height: min(86vh, 780px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .notifications-modal {
    width: min(480px, calc(100vw - 32px));
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid var(--border);
    background: var(--bgDark);
  }
  header h2 {
    margin: 0;
    font-size: 0.95rem;
  }
  .close {
    all: unset;
    cursor: pointer;
    padding: 0.2rem 0.4rem;
    border-radius: 0.35rem;
    color: var(--textMuted);
  }
  .close:hover {
    background: var(--bgLight);
    color: var(--text);
  }
  .picker-modal-body,
  .notifications-body {
    overflow: auto;
    padding: 0.75rem 1rem;
  }
</style>
