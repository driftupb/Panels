<script lang="ts">
  import { discovery } from "$lib/robot/discovery.svelte"
  import { profiles } from "$lib/robot/profiles.svelte"
  import { robotManager } from "$lib/robot/manager.svelte"
  import { ui } from "$lib/ui.svelte"
  import type { SavedRobotProfile } from "@panels/sdk"

  let { modal = false }: { modal?: boolean } = $props()
  let address = $state("")
  let connecting = $state<string | null>(null)

  interface Row {
    id: string
    name: string
    address: string
    online: boolean
    icon?: string
    description?: string
    authMode?: string
    capabilities?: Record<string, boolean | undefined>
    limits?: { maxConcurrentRequests: number; maxTelemetryHz: number }
    profile?: SavedRobotProfile
    saved: boolean
  }

  function iconUrl(row: Row): string | undefined {
    if (!row.icon) return undefined
    if (/^(data:|blob:)/i.test(row.icon)) return row.icon
    if (/^https?:/i.test(row.icon)) return row.icon
    // Relative icon paths only make sense while the robot is reachable (or the
    // saved profile has a cached data URL icon); otherwise fall back to initials.
    if (!row.online) return undefined
    try {
      return new URL(row.icon, `${row.address.replace(/\/$/, "")}/`).toString()
    } catch {
      return undefined
    }
  }

  const rows = $derived.by<Row[]>(() => {
    const list: Row[] = []
    const byId = new Map<string, Row>()
    for (const robot of discovery.discovered) {
      const row: Row = {
        id: robot.id,
        name: robot.name,
        address: robot.address,
        online: robot.online,
        icon: robot.icon,
        description: robot.description,
        authMode: robot.authMode,
        capabilities: robot.capabilities,
        limits: robot.limits,
        saved: false,
      }
      list.push(row)
      byId.set(robot.id, row)
    }
    for (const profile of profiles.profiles) {
      const existing = byId.get(profile.id)
      if (existing) {
        existing.profile = profile
        existing.saved = true
        existing.name = profile.name || existing.name
        existing.description = profile.description ?? existing.description
        existing.authMode = profile.authMode ?? existing.authMode
        existing.icon = profile.icon && (profile.icon.startsWith("data:") || existing.online === false) ? profile.icon : existing.icon
        existing.address = existing.online ? existing.address : profile.lastAddress
      } else {
        list.push({
          id: profile.id,
          name: profile.name,
          address: profile.lastAddress,
          online: false,
          icon: profile.icon,
          description: profile.description,
          authMode: profile.authMode,
          profile,
          saved: true,
        })
      }
    }
    return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
  })

  async function submitAddress(e: SubmitEvent) {
    e.preventDefault()
    if (!address.trim() || connecting) return
    connecting = "manual"
    try {
      if (await robotManager.connectToAddress(address.trim())) ui.pickerOpen = false
    } finally {
      connecting = null
    }
  }

  async function connectRow(row: Row) {
    if (connecting) return
    connecting = row.id
    try {
      if (await robotManager.connectToAddress(row.address)) ui.pickerOpen = false
    } finally {
      connecting = null
    }
  }

  async function openOffline(row: Row) {
    if (!row.profile || connecting) return
    connecting = row.id
    try {
      if (await robotManager.openOffline(row.profile)) ui.pickerOpen = false
    } finally {
      connecting = null
    }
  }

  function tierLabel(row: Row): string {
    if (row.capabilities?.declarativeOnly) return "MCU · declarative"
    if (row.capabilities?.ws) return "Full · HTTP+WS"
    return "Edge · polling"
  }
</script>

<div class="picker" class:modal>
  {#if !modal}
    <header class="hero">
      <h1>Generic Panels</h1>
      <p>Connect to any robot on your LAN — full compute, edge Linux, or constrained microcontroller.</p>
    </header>
  {/if}

  <form class="manual" onsubmit={submitAddress}>
    <input
      type="text"
      bind:value={address}
      placeholder="192.168.1.50:8080 or http://rover.local"
      aria-label="Robot address"
      data-testid="manual-address"
    />
    <button type="submit" disabled={connecting !== null} data-testid="manual-connect">
      {connecting === "manual" ? "Probing…" : "Connect"}
    </button>
  </form>

  {#if robotManager.error}
    <p class="notice error" role="alert" data-testid="connect-error">{robotManager.error}</p>
  {/if}

  <section class="list" aria-label="Robots">
    <h2>
      <span>Discovered &amp; saved robots</span>
      <small data-testid="robot-count">{rows.length}</small>
    </h2>
    {#if rows.length === 0}
      <p class="empty" data-testid="robot-empty">
        No robots discovered yet. Start a robot with UDP beacon/mDNS enabled, or enter its address above.
      </p>
    {/if}
    {#each rows as row (row.id)}
      <article class="robot-row" data-testid="robot-row-{row.id}">
        {#if iconUrl(row)}
          <img class="icon" src={iconUrl(row)} alt="" />
        {:else}
          <span class="icon placeholder">{row.name.slice(0, 1)}</span>
        {/if}
        <div class="info">
          <div class="title-line">
            <strong>{row.name}</strong>
            <span class="id">{row.id}</span>
            <span
              class="status"
              class:online={row.online}
              data-testid="robot-status-{row.id}"
              data-online={row.online}
            >
              <i></i>{row.online ? "Online" : "Offline"}
            </span>
          </div>
          <div class="address">{row.address}</div>
          {#if row.description}<div class="desc">{row.description}</div>{/if}
          <div class="chips">
            <span class="chip">{tierLabel(row)}</span>
            {#if row.authMode && row.authMode !== "none"}<span class="chip">auth: {row.authMode}</span>{/if}
            {#if row.limits}<span class="chip">max {row.limits.maxConcurrentRequests} req · {row.limits.maxTelemetryHz} Hz</span>{/if}
            {#if row.saved}<span class="chip saved">saved</span>{/if}
          </div>
        </div>
        <div class="actions">
          {#if row.online}
            <button
              type="button"
              class="primary"
              disabled={connecting !== null}
              data-testid="robot-connect-{row.id}"
              onclick={() => connectRow(row)}
            >
              {connecting === row.id ? "Connecting…" : row.saved ? "Switch" : "Connect"}
            </button>
          {:else if row.profile?.cached}
            <button
              type="button"
              disabled={connecting !== null}
              data-testid="robot-open-offline-{row.id}"
              onclick={() => openOffline(row)}
            >
              {connecting === row.id ? "Connecting…" : "Open offline"}
            </button>
          {:else if row.saved}
            <button
              type="button"
              disabled={connecting !== null}
              data-testid="robot-connect-{row.id}"
              onclick={() => connectRow(row)}
            >
              {connecting === row.id ? "Connecting…" : "Retry"}
            </button>
          {:else}
            <button
              type="button"
              disabled={connecting !== null}
              data-testid="robot-connect-{row.id}"
              onclick={() => connectRow(row)}
            >
              Connect
            </button>
          {/if}
        </div>
      </article>
    {/each}
  </section>
</div>

<style>
  .picker {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    width: min(760px, 100%);
    margin: 0 auto;
    padding: 1rem;
  }
  .picker.modal {
    width: min(760px, calc(100vw - 32px));
    max-height: min(80vh, 720px);
    overflow: auto;
    padding: 0.75rem;
  }
  .hero h1 {
    margin: 0 0 0.25rem;
    font-size: 1.35rem;
  }
  .hero p {
    margin: 0;
    color: var(--textMuted);
    font-size: 0.88rem;
  }
  .manual {
    display: flex;
    gap: 0.5rem;
  }
  .manual input {
    flex: 1;
    min-width: 0;
    padding: 0.55rem 0.75rem;
    border-radius: 0.45rem;
    border: 1px solid var(--border);
    background: var(--bgDark);
    color: var(--text);
    font-family: monospace;
  }
  button {
    padding: 0.5rem 0.85rem;
    border-radius: 0.45rem;
    border: 1px solid var(--borderStrong);
    background: var(--surfaceRaised);
    color: var(--text);
    font: inherit;
    font-size: 0.82rem;
    cursor: pointer;
    white-space: nowrap;
  }
  button:hover:not(:disabled) {
    background: var(--bgLight);
    border-color: var(--primary);
  }
  button.primary {
    border-color: var(--primary);
    color: var(--primary);
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .list h2 {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin: 0;
    font-size: 0.8rem;
    color: var(--textMuted);
    font-weight: 600;
  }
  .list h2 small {
    font-variant-numeric: tabular-nums;
  }
  .empty {
    margin: 0;
    padding: 1rem;
    border: 1px dashed var(--border);
    border-radius: 0.5rem;
    color: var(--textMuted);
    font-size: 0.82rem;
    text-align: center;
  }
  .robot-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.65rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 0.55rem;
    background: var(--bgMedium);
  }
  .icon {
    width: 40px;
    height: 40px;
    border-radius: 0.45rem;
    object-fit: cover;
    flex: none;
    background: var(--bgLight);
  }
  .icon.placeholder {
    display: grid;
    place-items: center;
    color: var(--textMuted);
    font-weight: 600;
  }
  .info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .title-line {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
  }
  .title-line strong {
    font-size: 0.9rem;
  }
  .id {
    font-family: monospace;
    font-size: 0.7rem;
    color: var(--textSubtle);
  }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.68rem;
    color: var(--textMuted);
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--bgDark);
  }
  .status i {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--textSubtle);
  }
  .status.online {
    color: var(--textOk);
  }
  .status.online i {
    background: var(--success);
  }
  .address {
    font-family: monospace;
    font-size: 0.72rem;
    color: var(--textMuted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .desc {
    font-size: 0.75rem;
    color: var(--textMuted);
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    margin-top: 2px;
  }
  .chip {
    font-size: 0.64rem;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid var(--border);
    color: var(--textMuted);
  }
  .chip.saved {
    border-color: var(--accent);
    color: var(--accent);
  }
  .actions {
    flex: none;
  }
  @media (max-width: 620px) {
    .robot-row {
      flex-wrap: wrap;
    }
    .actions {
      width: 100%;
    }
    .actions button {
      width: 100%;
    }
  }
</style>
