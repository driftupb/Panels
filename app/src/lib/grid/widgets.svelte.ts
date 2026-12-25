import { goto } from "$app/navigation"
import { getComponent } from "$lib/widgets/registry.svelte"
import type { Template, TemplateNavlet, TemplateWidget, TemplateWidgetGroup } from "$lib/types"
import { loadLayoutPresets, saveLayoutPresets, layoutKey } from "./layout-storage"
import { resetWorkspace } from "./workspace.svelte"

export type ExtendedWidgetGroup = TemplateWidgetGroup & {
  offset: { x: number; y: number }
  move: { x: number; y: number }
  selected: number
  isMoving: boolean
  id: string
  widgets: ExtendedWidget[]
  minW: number
  maxW: number
  minH: number
  maxH: number
}

export type ExtendedWidget = TemplateWidget & {
  isMoving: boolean
}

export type ExtendedTemplate = Omit<Template, "widgets"> & {
  widgets: ExtendedWidgetGroup[]
}

export type ManagerData = {
  selected: number
  data: ExtendedTemplate[]
}

function emptyTemplate(name = "Empty"): Template {
  return { name, widgets: [], navlets: [] }
}

export class Manager {
  template: ManagerData = {
    selected: 0,
    data: [],
  }
  enableInteractions = $state(false)
  robotId = $state<string | null>(null)
  storageKey = "layout"
  loading = false

  private applyConstraints(group: ExtendedWidgetGroup): ExtendedWidgetGroup {
    const components = group.widgets
      .map((w) => getComponent(w.widgetID, "widget"))
      .filter((c): c is NonNullable<typeof c> => Boolean(c))
    if (components.length === 0) return group
    const minW = Math.max(1, ...components.map((c) => c.minW ?? 1))
    const minH = Math.max(1, ...components.map((c) => c.minH ?? 1))
    const maxW = Math.max(minW, Math.min(60, ...components.map((c) => c.maxW ?? 60)))
    const maxH = Math.max(minH, Math.min(60, ...components.map((c) => c.maxH ?? 60)))
    return { ...group, minW, minH, maxW, maxH }
  }

  updateGroupConstraints(groupId: string) {
    const index = this.widgets.findIndex((w) => w.id === groupId)
    if (index === -1) return
    this.widgets[index] = this.applyConstraints(this.widgets[index])
  }

  processTemplate(t: Template): ExtendedTemplate {
    return {
      name: t.name,
      widgets: t.widgets.map((it, groupIndex) =>
        this.applyConstraints({
          offset: { x: 0, y: 0 },
          move: { x: 0, y: 0 },
          selected: 0,
          isMoving: false,
          id: `${t.name}-${groupIndex}-${Math.random().toString(36).slice(2)}`,
          widgets: it.widgets.map((w) => ({ isMoving: false, widgetID: w.widgetID })),
          x: it.x,
          y: it.y,
          w: it.w,
          h: it.h,
          minW: 1,
          maxW: 60,
          minH: 1,
          maxH: 60,
        }),
      ),
      navlets: t.navlets,
    }
  }

  unprocessTemplate(t: ExtendedTemplate): Template {
    return {
      name: t.name,
      navlets: t.navlets,
      widgets: t.widgets.map((group) => ({
        x: group.x,
        y: group.y,
        w: group.w,
        h: group.h,
        widgets: group.widgets.map((w) => ({ widgetID: w.widgetID })),
      })),
    }
  }

  updateGridSize(section: HTMLElement, viewport?: HTMLElement) {
    const bounds = (viewport ?? section).getBoundingClientRect()
    const columns = viewport ? 12 : this.MAX_GRID_WIDTH
    const rows = viewport ? 6 : this.MAX_GRID_HEIGHT
    this.WIDTH = bounds.width / columns
    this.HEIGHT = bounds.height / rows
  }

  loadRobot(robotId: string, templates: Template[]) {
    this.loading = true
    this.MAX_GRID_WIDTH = 36
    this.MAX_GRID_HEIGHT = 12
    this.robotId = robotId
    this.storageKey = layoutKey(robotId)
    const fallbackTemplates = templates.length > 0 ? templates : [emptyTemplate()]
    const saved = loadLayoutPresets(robotId)
    if (saved && saved.data.length > 0) {
      // Rehydrate saved layouts with fresh runtime fields.
      this.presets = {
        selected: saved.selected,
        data: saved.data.map((preset) => ({
          name: preset.name,
          navlets: Array.isArray(preset.navlets) ? preset.navlets : [],
          widgets: (preset.widgets ?? []).map((group: any, i: number) =>
            this.applyConstraints({
              ...group,
              id: group.id || `${preset.name}-${i}-${Math.random().toString(36).slice(2)}`,
              offset: group.offset ?? { x: 0, y: 0 },
              move: group.move ?? { x: 0, y: 0 },
              selected: group.selected ?? 0,
              isMoving: false,
              minW: group.minW ?? 1,
              maxW: group.maxW ?? 60,
              minH: group.minH ?? 1,
              maxH: group.maxH ?? 60,
              widgets: (group.widgets ?? []).map((w: any) => ({ ...w, isMoving: false })),
            }),
          ),
        })),
      }
    } else {
      this.presets = {
        selected: 0,
        data: fallbackTemplates.map((t) => this.processTemplate(t)),
      }
    }
    this.widgets = [...this.presets.data[this.presets.selected].widgets]
    this.navlets = [...this.presets.data[this.presets.selected].navlets]
    this.enableInteractions = true
    this.loading = false
    resetWorkspace()
  }

  clear() {
    this.widgets = []
    this.navlets = []
    this.presets = { selected: 0, data: [] }
    this.robotId = null
    this.loading = false
    resetWorkspace()
  }

  loadPreview(defaultTemplate: Template) {
    this.MAX_GRID_WIDTH = 36
    this.MAX_GRID_HEIGHT = 12
    this.presets = {
      selected: 0,
      data: [this.processTemplate(defaultTemplate)],
    }
    this.enableInteractions = false
    this.widgets = [...this.presets.data[this.presets.selected].widgets]
    this.navlets = [...this.presets.data[this.presets.selected].navlets]
  }

  addTemplate(t: Template) {
    if (!this.enableInteractions) return
    const processed = this.processTemplate(t)
    this.presets.data.push(processed)
    this.presets.selected = this.presets.data.length - 1
    this.widgets = [...this.presets.data[this.presets.selected].widgets]
    this.navlets = [...this.presets.data[this.presets.selected].navlets]
    this.save()
    goto("/")
  }

  replaceCurrentWith(t: Template) {
    if (!this.enableInteractions) return
    const processed = this.processTemplate(t)
    this.widgets = processed.widgets
    this.navlets = processed.navlets
    this.save()
  }

  deletePreset(index: number) {
    if (!this.enableInteractions) return
    if (this.presets.data.length <= 1) return
    this.presets.data.splice(index, 1)
    if (this.presets.selected === index) this.presets.selected = 0
    else if (this.presets.selected > index) this.presets.selected -= 1
    this.widgets = [...this.presets.data[this.presets.selected].widgets]
    this.navlets = [...this.presets.data[this.presets.selected].navlets]
    this.save()
  }

  newPreset() {
    if (!this.enableInteractions) return
    const base = this.presets.data[0] ?? this.processTemplate(emptyTemplate())
    const preset = JSON.parse(JSON.stringify(base)) as ExtendedTemplate
    preset.name = "Empty"
    preset.widgets.forEach((group, index) => {
      group.id = `Empty-${index}-${Math.random().toString(36).slice(2)}`
    })
    this.presets.data.push(preset)
    this.presets.selected = this.presets.data.length - 1
    this.widgets = [...this.presets.data[this.presets.selected].widgets]
    this.navlets = [...this.presets.data[this.presets.selected].navlets]
    this.save()
    goto("/")
  }

  change(index: number) {
    if (!this.enableInteractions) return
    this.save()
    this.presets.selected = index
    this.widgets = [...this.presets.data[this.presets.selected].widgets]
    this.navlets = [...this.presets.data[this.presets.selected].navlets]
    this.save()
    goto("/")
  }

  save() {
    if (!this.enableInteractions || this.loading) return
    while (this.presets.data.length <= this.presets.selected) {
      this.presets.data.push(this.processTemplate(emptyTemplate()))
    }
    this.presets.data[this.presets.selected].widgets = [...this.widgets]
    this.presets.data[this.presets.selected].navlets = [...this.navlets]
    if (this.robotId) saveLayoutPresets(this.robotId, this.presets)
  }

  presets: ManagerData = $state(this.template)
  widgets: ExtendedWidgetGroup[] = $state([])
  navlets: TemplateNavlet[] = $state([])
  isEmpty = $derived(this.widgets.length == 0 && this.navlets.length == 0)

  addNavlet() {
    if (!this.enableInteractions) return
    this.navlets.push({ navletID: "" })
    this.save()
  }

  removeNavlet(index: number) {
    if (!this.enableInteractions) return
    this.navlets.splice(index, 1)
    this.save()
  }

  isValidNavlet(navletID: string) {
    if (!this.enableInteractions) return true
    return getComponent(navletID, "navlet") != undefined
  }

  possibleWidgets = $state<ExtendedWidgetGroup[]>([])

  isMoving = $derived.by(() => {
    for (const w of this.widgets) if (w.isMoving) return true
    if (this.placeStart != null) return true
    return false
  })

  WIDTH = $state(200)
  HEIGHT = $state(100)
  MAX_GRID_WIDTH = $state(36)
  MAX_GRID_HEIGHT = $state(12)

  tabIndex = $state(0)
  tabWidgetID = $state("")
  tabName = $state("")

  isValid = $state(true)

  isColliding(a: ExtendedWidgetGroup, b: ExtendedWidgetGroup): boolean {
    return !(a.x + a.w <= b.x || a.x >= b.x + b.w || a.y + a.h <= b.y || a.y >= b.y + b.h)
  }

  removeWidget(id: string) {
    if (!this.enableInteractions) return
    this.widgets = this.widgets.filter((it) => it.id != id)
    this.save()
  }

  getWidget(x: number, y: number, widgets: ExtendedWidgetGroup[]) {
    return widgets.find((w) => x >= w.x && x < w.x + w.w && y >= w.y && y < w.y + w.h)
  }

  placeStart: { x: number; y: number } | null = $state(null)
  placeEnd: { x: number; y: number } | null = $state(null)
  place: { x: number; y: number; w: number; h: number } | null = $state(null)

  startPlace(x: number, y: number) {
    if (!this.enableInteractions) return
    this.placeStart = { x, y }
    this.place = { x, y, w: 1, h: 1 }
    this.updatePlace(x, y)
  }

  updatePlace(uX: number, uY: number) {
    if (!this.enableInteractions || this.placeStart == null) return
    this.placeEnd = { x: uX, y: uY }
    const w = Math.abs(uX - this.placeStart.x) + 1
    const h = Math.abs(uY - this.placeStart.y) + 1
    const x = Math.min(this.placeStart.x, uX)
    const y = Math.min(this.placeStart.y, uY)
    this.place = { x, y, w, h }
    const dummyWidget = this.dummyWidget(x, y, w, h)
    this.possibleWidgets = this.resolveCollisions(dummyWidget, [dummyWidget, ...this.widgets])
  }

  private dummyWidget(x: number, y: number, w: number, h: number): ExtendedWidgetGroup {
    return {
      offset: { x: 0, y: 0 },
      move: { x: 0, y: 0 },
      selected: 0,
      isMoving: false,
      id: Math.random().toString(),
      widgets: [],
      x,
      y,
      w,
      h,
      minW: 1,
      maxW: 60,
      minH: 1,
      maxH: 60,
    }
  }

  resetPlace() {
    if (!this.enableInteractions) return
    this.placeStart = null
    this.placeEnd = null
    this.place = null
  }

  endPlace(x: number, y: number) {
    if (!this.enableInteractions || this.placeStart == null) return
    this.updatePlace(x, y)
    if (this.place == null) return
    const dummyWidget = this.dummyWidget(this.place.x, this.place.y, this.place.w, this.place.h)
    this.widgets = this.resolveCollisions(dummyWidget, [...this.widgets, dummyWidget])
    this.placeStart = null
    this.placeEnd = null
    this.place = null
    this.save()
  }

  resolveCollisions(moved: ExtendedWidgetGroup, widgets: ExtendedWidgetGroup[]) {
    const updated = widgets.map((w) => ({ ...w }))
    const queue = [moved]
    while (queue.length > 0) {
      const current = queue.pop()!
      for (const widget of updated) {
        if (widget.id === current.id) continue
        if (!this.isColliding(current, widget)) continue
        const directions = [
          { dx: widget.x, dy: current.y + current.h },
          { dx: current.x + current.w, dy: current.y },
          { dx: current.x - widget.w, dy: current.y },
          { dx: widget.x, dy: current.y - widget.h },
        ]
        let movedSuccessfully = false
        for (const dir of directions) {
          const trial = { ...widget, x: dir.dx, y: dir.dy }
          if (!this.isOutOfBounds(trial) && !this.willCollide(trial, updated, widget.id)) {
            widget.x = trial.x
            widget.y = trial.y
            queue.push(widget)
            movedSuccessfully = true
            break
          }
        }
        if (!movedSuccessfully) {
          widget.y = current.y + current.h
          queue.push(widget)
        }
      }
    }
    if ([moved, ...updated].some((w) => this.isOutOfBounds(w))) {
      this.isValid = false
      return this.widgets
    }
    this.isValid = true
    return updated
  }

  willCollide(test: ExtendedWidgetGroup, widgets: ExtendedWidgetGroup[], excludeId: string) {
    return widgets.some((w) => w.id !== excludeId && this.isColliding(test, w))
  }

  isOutOfBounds(widget: ExtendedWidgetGroup): boolean {
    return (
      widget.x < 0 ||
      widget.y < 0 ||
      widget.x + widget.w > this.MAX_GRID_WIDTH ||
      widget.y + widget.h > this.MAX_GRID_HEIGHT
    )
  }

  exists(widgetID: string): boolean {
    return getComponent(widgetID, "widget") != undefined
  }

  updateMove(id: string) {
    if (!this.enableInteractions) return
    this.possibleWidgets = this.moveWidget(id, this.widgets)
  }

  updateResize(id: string) {
    if (!this.enableInteractions) return
    this.possibleWidgets = this.resizeWidget(id, this.widgets)
  }

  finishMoveWidget(id: string) {
    if (!this.enableInteractions) return
    this.widgets = this.moveWidget(id, this.widgets)
    this.save()
  }

  finishResizeWidget(id: string) {
    if (!this.enableInteractions) return
    this.widgets = this.resizeWidget(id, this.widgets)
    this.save()
  }

  getWidgetById(id: string, widgets: ExtendedWidgetGroup[]) {
    return widgets.find((it) => it.id == id)
  }

  moveWidget(id: string, widgets: ExtendedWidgetGroup[]): ExtendedWidgetGroup[] {
    const widget = this.getWidgetById(id, widgets)
    if (widget == undefined) return this.widgets
    const dx = Math.round(widget.move.x / this.WIDTH)
    const dy = Math.round(widget.move.y / this.HEIGHT)
    if (dx === 0 && dy === 0) return widgets.map((w) => ({ ...w, move: { x: 0, y: 0 } }))
    const updated = widgets.map((w) =>
      w.id === id ? { ...w, x: w.x + dx, y: w.y + dy, move: { x: 0, y: 0 } } : { ...w },
    )
    const moved = updated.find((w) => w.id === id)!
    return this.resolveCollisions(moved, updated)
  }

  resizeWidget(id: string, widgets: ExtendedWidgetGroup[]): ExtendedWidgetGroup[] {
    const widget = this.getWidgetById(id, widgets)
    if (widget == undefined) return this.widgets
    const dw = Math.round(widget.offset.x / this.WIDTH)
    const dh = Math.round(widget.offset.y / this.HEIGHT)
    const updated = widgets.map((w) =>
      w.id === id
        ? {
            ...w,
            w: clamp(w.minW, w.w + dw, w.maxW),
            y: w.y - (clamp(w.minH, w.h + dh, w.maxH) - w.h),
            h: clamp(w.minH, w.h + dh, w.maxH),
            offset: { x: 0, y: 0 },
          }
        : { ...w },
    )
    const resized = updated.find((w) => w.id === id)!
    return this.resolveCollisions(resized, updated)
  }
}

export const manager = $state({ manager: new Manager() })

function clamp(min: number, value: number, max: number) {
  return Math.min(Math.max(min, value), max)
}
