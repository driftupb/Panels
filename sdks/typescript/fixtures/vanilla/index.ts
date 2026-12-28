import { defineWidget, type PanelsWidgetContext } from "../../src/index"

export const panelsApiVersion = 1
export const mount = defineWidget((target: HTMLElement, ctx: PanelsWidgetContext) => {
  target.textContent = `Vanilla ${ctx.robotId}`
  return { destroy() { target.textContent = "" } }
}).mount
