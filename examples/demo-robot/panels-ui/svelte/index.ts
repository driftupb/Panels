import { mount, unmount } from "svelte"
import Widget from "./Widget.svelte"
import Navlet from "./Navlet.svelte"
import type { PanelsWidgetContext } from "@panels/sdk"

export const panelsApiVersion = 1

export const mounts = {
  widget(target: HTMLElement, ctx: PanelsWidgetContext) {
    const instance = mount(Widget, { target, props: { ctx } })
    return { destroy: () => unmount(instance) }
  },
  navlet(target: HTMLElement, ctx: PanelsWidgetContext) {
    const instance = mount(Navlet, { target, props: { ctx } })
    return { destroy: () => unmount(instance) }
  },
}
