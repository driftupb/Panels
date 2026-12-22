import { mount } from "svelte"
import Widget from "./Widget.svelte"
import type { PanelsWidgetContext } from "../../src/index"
export const panelsApiVersion = 1
export const mount = (target: HTMLElement, ctx: PanelsWidgetContext) => {
  const instance = mount(Widget, { target, props: { ctx } })
  return { destroy: () => instance.$destroy() }
}
