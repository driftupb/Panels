<script lang="ts">
  import IconBellRegular from "phosphor-icons-svelte/IconBellRegular.svelte"
  import IconGearSixRegular from "phosphor-icons-svelte/IconGearSixRegular.svelte"
  import IconSlidersHorizontalRegular from "phosphor-icons-svelte/IconSlidersHorizontalRegular.svelte"
  import IconPlusRegular from "phosphor-icons-svelte/IconPlusRegular.svelte"
  import IconTrashRegular from "phosphor-icons-svelte/IconTrashRegular.svelte"
  import Overlay from "$lib/ui/Overlay.svelte"
  import PreviewCard from "$lib/ui/PreviewCard.svelte"
  import TemplateLive from "$lib/grid/TemplateLive.svelte"
  import { confirmDelete } from "$lib/ui/confirm.svelte"
  import Navlets from "$lib/navlets/Navlets.svelte"
  import { global } from "$lib/state.svelte"
  import { ui } from "$lib/ui.svelte"
  import { robotManager } from "$lib/robot/manager.svelte"
  import type { Manager } from "$lib/grid/widgets.svelte"

  let { manager }: { manager: Manager } = $props()
</script>

<nav class="topbar" aria-label="Panels top bar">
  <div class="brand">
    <span class="logo" aria-hidden="true">◆</span>
    <strong>Panels</strong>
  </div>

  <button
    class="robot-switcher"
    type="button"
    data-testid="robot-switcher"
    title="Switch robot"
    onclick={() => (ui.pickerOpen = true)}
  >
    {#if robotManager.activeProfile?.icon}
      <img class="robot-icon" src={robotManager.activeProfile.icon} alt="" />
    {:else}
      <span class="robot-icon placeholder">R</span>
    {/if}
    <span class="robot-meta">
      <strong>{robotManager.activeProfile?.name ?? "Select robot"}</strong>
      <small>{robotManager.activeProfile?.lastAddress ?? "No robot connected"}</small>
    </span>
    <span
      class="status-pill"
      class:online={robotManager.status === "online"}
      class:offline={robotManager.offline}
      data-testid="connection-status"
    >
      {#if robotManager.offline}offline{:else if robotManager.status === "online"}online{:else}{robotManager.status}{/if}
    </span>
  </button>

  <div class="navlets">
    <Navlets {manager} />
  </div>

  <div class="right">
    <Overlay triggerStyle="display:grid;place-items:center;width:34px;height:34px;padding:0;border:0;border-radius:0.4rem;background:transparent;color:var(--textMuted);cursor:pointer;">
      {#snippet trigger()}
        <span aria-label="Layout presets" data-testid="presets-button"><IconSlidersHorizontalRegular /></span>
      {/snippet}
      {#snippet overlay({ close }: { close: () => void })}
        <div class="presets-overlay">
          <header class="presets-head">
            <strong>Layout presets</strong>
            <button
              class="text-btn"
              type="button"
              data-testid="new-preset"
              onclick={() => {
                manager.newPreset()
                close()
              }}
            >
              <IconPlusRegular /> New empty
            </button>
          </header>
          <ul class="preset-list">
            {#each manager.presets.data as preset, index}
              <li class:selected={manager.presets.selected === index}>
                <button
                  class="pick"
                  type="button"
                  aria-label="Open {preset.name}"
                  data-testid="preset-{index}"
                  aria-pressed={manager.presets.selected === index}
                  onclick={() => {
                    manager.change(index)
                    close()
                  }}
                >
                  {preset.name}
                </button>
                <input
                  class="preset-name"
                  aria-label="Preset name"
                  bind:value={manager.presets.data[index].name}
                  oninput={() => manager.save()}
                />
                <button
                  class="preset-icon danger"
                  type="button"
                  aria-label="Delete preset"
                  disabled={manager.presets.data.length === 1}
                  onclick={() =>
                    confirmDelete(
                      "Delete preset?",
                      `"${manager.presets.data[index].name}" and everything on it will be removed.`,
                      () => manager.deletePreset(index),
                    )}
                >
                  <IconTrashRegular />
                </button>
              </li>
            {/each}
          </ul>
          {#if global.allTemplates.length > 0}
            <div class="templates-section">
              <strong>Add a template</strong>
              <div class="tpl-grid">
                {#each global.allTemplates as t}
                  <PreviewCard
                    lazy
                    name={t.name}
                    detail="{t.widgets.length} groups · {t.navlets.length} navlets"
                    onclick={() => {
                      manager.addTemplate(t)
                      close()
                    }}
                  >
                    <TemplateLive {t} />
                  </PreviewCard>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      {/snippet}
    </Overlay>
    <button
      class="icon-btn"
      type="button"
      aria-label="Notifications"
      data-testid="notifications-button"
      onclick={() => {
        ui.notificationsOpen = true
        global.notificationsManager.markAllRead()
      }}
    >
      <IconBellRegular />
      {#if global.unreadNotifications > 0}
        <span class="badge">{global.unreadNotifications}</span>
      {/if}
    </button>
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
</nav>

<style>
  .topbar {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 52px;
    margin: var(--gutter);
    margin-bottom: 0;
    padding: 0 0.6rem;
    background: var(--bgMedium);
    border: 1px solid var(--border);
    border-radius: 0.55rem;
    flex-wrap: wrap;
    row-gap: 0.25rem;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0 0.25rem;
  }
  .logo {
    color: var(--primary);
    font-size: 1rem;
  }
  .robot-switcher {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.3rem 0.55rem;
    border: 1px solid var(--border);
    border-radius: 0.45rem;
    background: var(--bgDark);
    color: var(--text);
    font: inherit;
    cursor: pointer;
    max-width: 300px;
    text-align: left;
  }
  .robot-switcher:hover {
    border-color: var(--borderStrong);
    background: var(--bgLight);
  }
  .robot-switcher:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 2px;
  }
  .robot-icon {
    width: 28px;
    height: 28px;
    border-radius: 0.35rem;
    object-fit: cover;
    background: var(--bgLight);
    flex: none;
  }
  .robot-icon.placeholder {
    display: grid;
    place-items: center;
    color: var(--textMuted);
    font-size: 0.8rem;
  }
  .robot-meta {
    display: flex;
    flex-direction: column;
    min-width: 0;
    line-height: 1.15;
  }
  .robot-meta strong {
    font-size: 0.82rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .robot-meta small {
    font-size: 0.66rem;
    color: var(--textSubtle);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status-pill {
    font-size: 0.65rem;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--bgLight);
    color: var(--textMuted);
    flex: none;
  }
  .status-pill.online {
    color: var(--textOk);
  }
  .status-pill.offline {
    color: var(--textWarn);
  }
  .navlets {
    flex: 1 1 220px;
    min-width: 0;
  }
  .right {
    display: flex;
    align-items: center;
    gap: 0.2rem;
    margin-left: auto;
  }
  .icon-btn {
    position: relative;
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
  .icon-btn:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 2px;
  }
  .presets-overlay {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    width: min(560px, calc(100vw - 32px));
    max-height: min(76vh, 640px);
    overflow: auto;
    padding: 0.75rem;
  }
  .presets-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .text-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    border: 1px solid var(--border);
    background: var(--surfaceRaised);
    color: var(--text);
    border-radius: 0.4rem;
    padding: 0.3rem 0.55rem;
    font: inherit;
    font-size: 0.75rem;
    cursor: pointer;
  }
  .text-btn:hover {
    border-color: var(--borderStrong);
    background: var(--bgLight);
  }
  .preset-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.35rem;
  }
  .preset-list li {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.3rem;
    border: 1px solid var(--border);
    border-radius: 0.45rem;
    background: var(--bgDark);
  }
  .preset-list li.selected {
    border-color: var(--primary);
  }
  .pick {
    border: 1px solid var(--border);
    background: var(--bgMedium);
    color: var(--text);
    border-radius: 0.35rem;
    padding: 0.3rem 0.55rem;
    font: inherit;
    font-size: 0.75rem;
    cursor: pointer;
  }
  .preset-name {
    flex: 1;
    min-width: 0;
    padding: 0.3rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: 0.35rem;
    background: var(--bgMedium);
    color: var(--text);
    font: inherit;
    font-size: 0.78rem;
  }
  .preset-icon {
    display: grid;
    place-items: center;
    width: 1.6rem;
    height: 1.6rem;
    border: 0;
    border-radius: 0.35rem;
    background: transparent;
    color: var(--textMuted);
    cursor: pointer;
  }
  .preset-icon:hover:not(:disabled) {
    background: var(--bgLight);
    color: var(--danger);
  }
  .templates-section {
    display: grid;
    gap: 0.4rem;
  }
  .tpl-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: 0.5rem;
  }
  .badge {
    position: absolute;
    top: 2px;
    right: 0;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    border-radius: 999px;
    background: var(--danger);
    color: var(--text);
    font-size: 0.55rem;
    font-weight: 700;
    display: grid;
    place-items: center;
  }
</style>
