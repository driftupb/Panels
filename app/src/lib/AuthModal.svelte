<script lang="ts">
  import Portal from "svelte-portal"
  import { robotManager } from "$lib/robot/manager.svelte"

  let keyInput = $state("")
  let username = $state("")
  let password = $state("")

  const prompt = $derived(robotManager.authPrompt)

  async function submit(e: SubmitEvent) {
    e.preventDefault()
    if (!prompt) return
    if (prompt.kind === "key") await robotManager.submitAuth({ key: keyInput })
    else await robotManager.submitAuth({ username, password })
  }

  function cancel() {
    void robotManager.cancelAuth()
    keyInput = ""
    username = ""
    password = ""
  }
</script>

{#if prompt}
  <Portal>
    <div class="backdrop" role="presentation"></div>
    <div class="dialog" role="dialog" aria-modal="true" aria-label="Robot authentication" data-testid="auth-modal">
      <header>
        <h2>Authentication required</h2>
        <span class="robot">{prompt.profile.name}</span>
      </header>
      <p class="message">{prompt.message}</p>
      <form onsubmit={submit}>
        {#if prompt.kind === "key"}
          <label>
            <span>API key</span>
            <input
              type="password"
              bind:value={keyInput}
              placeholder="Bearer token"
              data-testid="auth-key"
              autocomplete="off"
              required
            />
          </label>
        {:else}
          <label>
            <span>Username</span>
            <input
              type="text"
              bind:value={username}
              data-testid="auth-username"
              autocomplete="username"
              required
            />
          </label>
          <label>
            <span>Password</span>
            <input
              type="password"
              bind:value={password}
              data-testid="auth-password"
              autocomplete="current-password"
              required
            />
          </label>
        {/if}
        {#if prompt.error}
          <p class="notice error" role="alert" data-testid="auth-error">{prompt.error}</p>
        {/if}
        <div class="actions">
          <button type="button" onclick={cancel} data-testid="auth-cancel">Cancel</button>
          <button
            type="submit"
            class="primary"
            disabled={robotManager.busy}
            data-testid="auth-submit"
          >
            {robotManager.busy ? "Signing in…" : prompt.kind === "key" ? "Unlock" : "Log in"}
          </button>
        </div>
      </form>
    </div>
  </Portal>
{/if}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 1200;
    background: rgba(0, 0, 0, 0.55);
  }
  .dialog {
    position: fixed;
    z-index: 1201;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: min(420px, calc(100vw - 32px));
    padding: 1rem;
    background: var(--bgMedium);
    border: 1px solid var(--borderStrong);
    border-radius: 0.7rem;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
  }
  header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
  }
  h2 {
    margin: 0;
    font-size: 1rem;
  }
  .robot {
    font-size: 0.75rem;
    color: var(--textMuted);
  }
  .message {
    margin: 0.4rem 0 0.9rem;
    font-size: 0.82rem;
    color: var(--textMuted);
  }
  form {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.75rem;
    color: var(--textMuted);
  }
  input {
    padding: 0.5rem 0.65rem;
    border-radius: 0.4rem;
    border: 1px solid var(--border);
    background: var(--bgDark);
    color: var(--text);
    font: inherit;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
    margin-top: 0.25rem;
  }
  button {
    padding: 0.45rem 0.8rem;
    border-radius: 0.4rem;
    border: 1px solid var(--borderStrong);
    background: var(--surfaceRaised);
    color: var(--text);
    font: inherit;
    cursor: pointer;
  }
  button.primary {
    border-color: var(--primary);
    color: var(--primary);
  }
  button:hover:not(:disabled) {
    background: var(--bgLight);
  }
</style>
