import { createRoot } from "react-dom/client"
import type { PanelsWidgetContext } from "../../src/index"
export const panelsApiVersion = 1
function Widget({ ctx }: { ctx: PanelsWidgetContext }) {
  return <p>React {ctx.robotId}</p>
}
export const mount = (target: HTMLElement, ctx: PanelsWidgetContext) => {
  const root = createRoot(target)
  root.render(<Widget ctx={ctx} />)
  return { destroy: () => root.unmount() }
}
