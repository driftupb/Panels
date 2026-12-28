<script lang="ts">
  import Portal from "svelte-portal"
  import { THEMES, theme, type ThemeId } from "$lib/theme.svelte"
  import { globalSettings, LATENCY_MODES } from "$lib/global-settings.svelte"
  import { robotSettings } from "$lib/robot/settings.svelte"
  import { robotManager } from "$lib/robot/manager.svelte"
  import { updates } from "$lib/update.svelte"
  import type { SettingsField } from "@panels/sdk"

  let { show = false, onclose }: { show?: boolean; onclose?: () => void } = $props()

  let actionMessage = $state("")

  function handleKeydown(e: KeyboardEvent) {
    if (show && e.key === "Escape") onclose?.()
  }

  async function updateField(field: SettingsField, raw: string | boolean) {
    let value: string | number | boolean
    if (field.type === "boolean") value = Boolean(raw)
    else if (field.type === "range" || field.type === "number") {
      let num = Number(raw)
      if (!Number.isFinite(num)) return
      if (field.min !== undefined) num = Math.max(field.min, num)
      if (field.max !== undefined) num = Math.min(field.max, num)
      value = num
    } else if (field.type === "select") {
      const match = field.options?.find((o) => String(o.value) === String(raw))
      value = match ? match.value : String(raw)
    } else value = String(raw)
    try {
      await robotSettings.set(field.key, value)
    } catch (error) {
      actionMessage = error instanceof Error ? error.message : String(error)
    }
  }

  async function runAction(field: SettingsField) {
    try {
      actionMessage = ""
      await robotSettings.performAction(field.key)
      actionMessage = `${field.label} completed`
    } catch (error) {
      actionMessage = error instanceof Error ? error.message : String(error)
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if show}
  <Portal>
    <div class="backdrop" role="presentation" onclick={() => onclose?.()}></div>
    <div class="settings" role="dialog" aria-modal="true" aria-label="Settings" data-testid="settings-overlay">
      <header>
        <h2>Settings</h2>
        <button class="close" onclick={() => onclose?.()} aria-label="Close settings">✕</button>
      </header>
      <div class="body">
        <section>
          <h3>App updates</h3>
          <div class="update-row">
            <span>Generic Panels {typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : ""}</span>
            <div class="update-actions">
              <button
                type="button"
                class="chip"
                data-testid="check-updates"
                disabled={["checking", "downloading", "verifying", "installing"].includes(updates.status)}
                onclick={() => updates.check()}
              >
                {updates.status === "checking" ? "Checking…" : "Check for updates"}
              </button>
              {#if updates.status === "available"}
                <button
                  type="button"
                  class="chip active"
                  data-testid="install-update"
                  onclick={() => updates.install()}
                >
                  Install {updates.version}
                </button>
              {/if}
            </div>
          </div>
          {#if updates.message}
            <p class="notice" class:error={updates.status === "error"} data-testid="update-message">
              {updates.message}{#if updates.status === "downloading" || updates.status === "verifying"} {Math.round(updates.progress * 100)}%{/if}
            </p>
          {/if}
        </section>

        <section>
          <h3>Theme</h3>
          <div class="themes">
            {#each THEMES as t}
              <button
                type="button"
                class="chip"
                class:active={theme.current === t.id}
                data-testid="theme-{t.id}"
                onclick={() => globalSettings.setTheme(t.id as ThemeId)}
              >
                {t.name}
              </button>
            {/each}
          </div>
        </section>

        <section>
          <h3>Latency / Edge Bandwidth Mode</h3>
          <div class="themes">
            {#each LATENCY_MODES as mode}
              <button
                type="button"
                class="chip"
                class:active={globalSettings.latencyMode === mode.id}
                title={mode.note}
                data-testid="latency-{mode.id}"
                onclick={() => globalSettings.setLatencyMode(mode.id)}
              >
                {mode.name}
              </button>
            {/each}
          </div>
          <div class="overrides">
            <label>
              <span>Max telemetry Hz override</span>
              <input
                type="number"
                min="1"
                max="60"
                step="1"
                data-testid="override-max-hz"
                value={globalSettings.maxTelemetryHz ?? ""}
                placeholder="robot default"
                onchange={(e) => {
                  const value = Number((e.currentTarget as HTMLInputElement).value)
                  globalSettings.setMaxTelemetryHz(value > 0 ? value : undefined)
                }}
              />
            </label>
            <label>
              <span>Stream quality</span>
              <select
                data-testid="override-stream-quality"
                value={globalSettings.streamQuality ?? ""}
                onchange={(e) => {
                  const v = (e.currentTarget as HTMLSelectElement).value
                  globalSettings.setStreamQuality(
                    v === "low" || v === "medium" || v === "high" ? v : undefined,
                  )
                }}
              >
                <option value="">robot default</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </select>
            </label>
          </div>
        </section>

        <section class="robot-settings">
          <h3>
            Robot settings
            {#if robotManager.activeProfile}<small>· {robotManager.activeProfile.name}</small>{/if}
          </h3>
          {#if !robotManager.ready}
            <p class="notice">Connect to a robot to edit its settings.</p>
          {:else if !robotSettings.schema}
            <p class="notice">This robot does not expose a settings schema.</p>
          {:else}
            {#each robotSettings.schema.sections as section (section.id)}
              <div class="schema-section" data-section={section.id}>
                <h4>{section.title}</h4>
                {#if section.description}<p class="section-desc">{section.description}</p>{/if}
                {#each section.fields as field (field.key)}
                  <div class="field" data-field={field.key}>
                    <label for={`setting-${field.key}`}>{field.label}</label>
                    {#if field.type === "boolean"}
                      <input
                        id={`setting-${field.key}`}
                        type="checkbox"
                        data-testid="setting-{field.key}"
                        checked={Boolean(robotSettings.get(field.key) ?? field.default)}
                        disabled={robotManager.offline}
                        onchange={(e) => updateField(field, (e.currentTarget as HTMLInputElement).checked)}
                      />
                    {:else if field.type === "range"}
                      <div class="range-row">
                        <input
                          id={`setting-${field.key}`}
                          type="range"
                          data-testid="setting-{field.key}"
                          min={field.min ?? 0}
                          max={field.max ?? 100}
                          step={field.step ?? 1}
                          value={Number(robotSettings.get(field.key) ?? field.default ?? field.min ?? 0)}
                          disabled={robotManager.offline}
                          onchange={(e) => updateField(field, (e.currentTarget as HTMLInputElement).value)}
                        />
                        <output>{String(robotSettings.get(field.key) ?? field.default ?? "")}</output>
                      </div>
                    {:else if field.type === "number"}
                      <input
                        id={`setting-${field.key}`}
                        type="number"
                        data-testid="setting-{field.key}"
                        min={field.min}
                        max={field.max}
                        step={field.step ?? 1}
                        value={Number(robotSettings.get(field.key) ?? field.default ?? 0)}
                        disabled={robotManager.offline}
                        onchange={(e) => updateField(field, (e.currentTarget as HTMLInputElement).value)}
                      />
                    {:else if field.type === "select"}
                      <select
                        id={`setting-${field.key}`}
                        data-testid="setting-{field.key}"
                        value={String(robotSettings.get(field.key) ?? field.default ?? "")}
                        disabled={robotManager.offline}
                        onchange={(e) => updateField(field, (e.currentTarget as HTMLSelectElement).value)}
                      >
                        {#each field.options ?? [] as option}
                          <option value={String(option.value)}>{option.label}</option>
                        {/each}
                      </select>
                    {:else if field.type === "string"}
                      <input
                        id={`setting-${field.key}`}
                        type="text"
                        data-testid="setting-{field.key}"
                        value={String(robotSettings.get(field.key) ?? field.default ?? "")}
                        placeholder={field.placeholder}
                        disabled={robotManager.offline}
                        onchange={(e) => updateField(field, (e.currentTarget as HTMLInputElement).value)}
                      />
                    {:else if field.type === "action"}
                      <button
                        type="button"
                        class="chip"
                        data-testid="setting-{field.key}"
                        disabled={robotManager.offline || robotSettings.saving === field.key}
                        onclick={() => runAction(field)}
                      >
                        {robotSettings.saving === field.key ? "Running…" : field.label}
                      </button>
                    {/if}
                    {#if field.description}<small class="field-desc">{field.description}</small>{/if}
                  </div>
                {/each}
              </div>
            {/each}
            {#if actionMessage}<p class="notice" data-testid="settings-message">{actionMessage}</p>{/if}
          {/if}
        </section>
      </div>
    </div>
  </Portal>
{/if}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    z-index: 1000;
  }
  .settings {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: min(560px, calc(100vw - 32px));
    max-height: min(86vh, 760px);
    overflow: auto;
    background: var(--bgMedium);
    border: 1px solid var(--borderStrong);
    border-radius: 0.75rem;
    padding: 1rem;
    z-index: 1001;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  h2 {
    margin: 0;
    font-size: 1rem;
  }
  h3 {
    margin: 0 0 0.5rem;
    font-size: 0.82rem;
    color: var(--textMuted);
  }
  h3 small {
    font-weight: 400;
  }
  h4 {
    margin: 0 0 0.35rem;
    font-size: 0.85rem;
  }
  .close {
    background: transparent;
    border: none;
    color: inherit;
    font-size: 1rem;
    cursor: pointer;
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  .themes {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .chip {
    padding: 0.35rem 0.65rem;
    border-radius: 0.45rem;
    border: 1px solid var(--border);
    background: var(--surfaceRaised);
    color: var(--text);
    cursor: pointer;
    font: inherit;
    font-size: 0.78rem;
  }
  .chip.active {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 20%, transparent);
  }
  .chip:hover:not(:disabled) {
    border-color: var(--borderStrong);
  }
  .update-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.5rem;
    font-size: 0.78rem;
    color: var(--textMuted);
  }
  .update-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .overrides {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 0.6rem;
    margin-top: 0.6rem;
  }
  .overrides label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.72rem;
    color: var(--textMuted);
  }
  input,
  select {
    padding: 0.4rem 0.55rem;
    border-radius: 0.4rem;
    border: 1px solid var(--border);
    background: var(--bgDark);
    color: var(--text);
    font: inherit;
    font-size: 0.8rem;
  }
  .robot-settings {
    border-top: 1px solid var(--border);
    padding-top: 0.8rem;
  }
  .schema-section {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    margin-bottom: 0.8rem;
  }
  .section-desc,
  .field-desc {
    font-size: 0.7rem;
    color: var(--textSubtle);
  }
  .field {
    display: grid;
    grid-template-columns: minmax(120px, 1fr) minmax(150px, 1.2fr);
    align-items: center;
    gap: 0.25rem 0.75rem;
    font-size: 0.8rem;
  }
  .field label {
    color: var(--textMuted);
  }
  .field-desc {
    grid-column: 1 / -1;
  }
  .range-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .range-row input {
    flex: 1;
  }
  .range-row output {
    font-family: monospace;
    font-size: 0.78rem;
    min-width: 2.5rem;
    text-align: right;
  }
  input[type="checkbox"] {
    width: 1rem;
    height: 1rem;
    justify-self: start;
  }
</style>
