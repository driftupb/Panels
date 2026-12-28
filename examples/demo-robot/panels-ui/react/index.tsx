import { createRoot } from "react-dom/client"
import { useEffect, useState } from "react"
import type { PanelsWidgetContext } from "@panels/sdk"

export const panelsApiVersion = 1
const BUILD_TAG = "PANELS_BUILD_REV"

const styles = `
.demo-react-widget { display:flex; flex-direction:column; gap:8px; height:100%; padding:10px; box-sizing:border-box; font-size:0.82rem; }
.demo-react-widget header { display:flex; justify-content:space-between; align-items:center; gap:8px; }
.demo-react-widget .pill { font-size:0.68rem; padding:2px 7px; border-radius:999px; background:color-mix(in srgb, var(--accent) 20%, transparent); color:var(--accent); }
.demo-react-widget .rows { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:4px 10px; }
.demo-react-widget .rows div { display:flex; justify-content:space-between; gap:6px; border-bottom:1px solid var(--border); padding-bottom:2px; }
.demo-react-widget span { color:var(--textMuted); }
.demo-react-widget b { font-family:monospace; overflow:hidden; text-overflow:ellipsis; }
.demo-react-widget button { align-self:flex-start; padding:0.35rem 0.7rem; border-radius:0.4rem; border:1px solid var(--borderStrong); background:var(--surfaceRaised); color:var(--text); cursor:pointer; }
.demo-react-widget small { color:var(--textMuted); }
`

function ReactWidget({ ctx }: { ctx: PanelsWidgetContext }) {
  const [telemetry, setTelemetry] = useState<Record<string, any>>({})
  const [events, setEvents] = useState(0)
  const [batched, setBatched] = useState("")
  const [visible, setVisible] = useState(ctx.visibility)
  const [latency, setLatency] = useState(ctx.globalSettings.latencyMode)
  const [label, setLabel] = useState(String(ctx.settings.get("label") ?? "—"))

  useEffect(() => {
    const offVis = ctx.onVisibilityChange?.((value) => setVisible(value))
    const off = ctx.transport.subscribe("telemetry", (payload) => {
      setTelemetry(payload as Record<string, any>)
      setEvents((n) => n + 1)
    })
    const offSettings = ctx.settings.subscribe?.((values) => {
      setLabel(String(values.label ?? "—"))
    })
    const timer = setInterval(() => setLatency(ctx.globalSettings.latencyMode), 500)
    return () => {
      off()
      offVis?.()
      offSettings?.()
      clearInterval(timer)
    }
  }, [ctx])

  async function fetchStatus() {
    try {
      const result = await ctx.transport.fetchBatched<any>({ path: "/panels/v1/status" })
      setBatched(`status ${result.status} · rev ${result.assetsVersion}`)
    } catch (error) {
      setBatched(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <div className="demo-react-widget" data-widget="demo-react" data-build-tag={BUILD_TAG}>
      <style>{styles}</style>
      <header>
        <strong>React Status</strong>
        <span className="pill">build {BUILD_TAG}</span>
      </header>
      <div className="rows">
        <div><span>Battery</span><b>{String(telemetry.battery ?? "—")}%</b></div>
        <div><span>Speed</span><b>{String(telemetry.speed ?? "—")}</b></div>
        <div><span>Revision</span><b>{String(telemetry.rev ?? "—")}</b></div>
        <div><span>Events</span><b>{events}</b></div>
        <div><span>Visible</span><b>{String(visible)}</b></div>
        <div><span>Latency</span><b>{latency}</b></div>
        <div><span>Label</span><b>{label}</b></div>
      </div>
      <button type="button" onClick={fetchStatus}>Batch status</button>
      {batched ? <small>{batched}</small> : null}
    </div>
  )
}

export function mount(target: HTMLElement, ctx: PanelsWidgetContext) {
  const root = createRoot(target)
  root.render(<ReactWidget ctx={ctx} />)
  return {
    destroy() {
      root.unmount()
    },
  }
}
