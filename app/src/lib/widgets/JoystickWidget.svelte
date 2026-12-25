<script lang="ts">
  import type { PanelsWidgetContext, DeclarativeWidgetConfig } from "@panels/sdk"

  let { ctx, config = {} }: { ctx: PanelsWidgetContext; config?: DeclarativeWidgetConfig } =
    $props()

  const topic = $derived((config.topic as string) ?? "drive")
  let pad: HTMLDivElement | undefined = $state()
  let x = $state(0)
  let y = $state(0)
  let active = $state(false)
  let lastSent = 0

  function update(event: PointerEvent) {
    if (!pad) return
    const rect = pad.getBoundingClientRect()
    const radius = Math.min(rect.width, rect.height) / 2 - 12
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    let nx = (event.clientX - cx) / radius
    let ny = -(event.clientY - cy) / radius
    const length = Math.hypot(nx, ny)
    if (length > 1) {
      nx /= length
      ny /= length
    }
    x = Math.round(nx * 100) / 100
    y = Math.round(ny * 100) / 100
    const now = performance.now()
    if (active && now - lastSent > 60) {
      lastSent = now
      void ctx.transport.publish(topic, { x, y })
    }
  }

  function down(event: PointerEvent) {
    active = true
    ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
    update(event)
    void ctx.transport.publish(topic, { x, y })
  }

  function move(event: PointerEvent) {
    if (!active) return
    update(event)
  }

  function up() {
    if (!active) return
    active = false
    x = 0
    y = 0
    void ctx.transport.publish(topic, { x: 0, y: 0 })
  }
</script>

<div class="builtin-widget joystick-widget" data-testid="joystick-widget">
  <header class="widget-header">
    <strong>{(config.title as string) ?? "Joystick"}</strong>
    <span class="coords" data-testid="joystick-coords">{x.toFixed(2)}, {y.toFixed(2)}</span>
  </header>
  <div class="stage">
    <div
      class="pad"
      bind:this={pad}
      data-testid="joystick-pad"
      role="application"
      aria-label="Virtual joystick"
      onpointerdown={down}
      onpointermove={move}
      onpointerup={up}
      onpointercancel={up}
    >
      <div class="crosshair"></div>
      <div class="knob" style="--kx:{x * 34}px; --ky:{-y * 34}px;" class:active></div>
    </div>
  </div>
</div>

<style>
  .builtin-widget {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    height: 100%;
    min-height: 0;
  }
  .joystick-widget .widget-header {
    margin-bottom: 0;
  }
  .coords {
    font-family: monospace;
    font-size: 0.75rem;
    color: var(--textMuted);
  }
  .stage {
    flex: 1;
    min-height: 0;
    display: grid;
    place-items: center;
  }
  .pad {
    position: relative;
    width: min(120px, 80%);
    aspect-ratio: 1;
    border-radius: 999px;
    border: 1px solid var(--borderStrong);
    background: radial-gradient(circle at center, var(--bgDark), var(--bgLight));
    touch-action: none;
    overflow: hidden;
  }
  .crosshair::before,
  .crosshair::after {
    content: "";
    position: absolute;
    background: var(--border);
  }
  .crosshair::before {
    left: 0;
    right: 0;
    top: 50%;
    height: 1px;
  }
  .crosshair::after {
    top: 0;
    bottom: 0;
    left: 50%;
    width: 1px;
  }
  .knob {
    position: absolute;
    width: 34%;
    height: 34%;
    left: 33%;
    top: 33%;
    border-radius: 999px;
    background: var(--primary);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4);
    transform: translate(var(--kx), var(--ky));
    pointer-events: none;
  }
  .knob.active {
    background: var(--accent);
  }
</style>
