import type { NavletManifest, RobotInfo, RobotManifest, WidgetManifest } from "@panels/sdk"
import type { Component } from "svelte"
import type { DashboardComponent, Template } from "$lib/types"
import { global } from "$lib/state.svelte"
import WorkspacesNavlet from "$lib/navlets/WorkspacesNavlet.svelte"
import ConnectionNavlet from "$lib/navlets/ConnectionNavlet.svelte"
import BadgeNavlet from "$lib/navlets/BadgeNavlet.svelte"
import TelemetryWidget from "$lib/widgets/TelemetryWidget.svelte"
import PlotWidget from "$lib/widgets/PlotWidget.svelte"
import ControlsWidget from "$lib/widgets/ControlsWidget.svelte"
import JoystickWidget from "$lib/widgets/JoystickWidget.svelte"
import LogsWidget from "$lib/widgets/LogsWidget.svelte"
import GamepadWidget from "$lib/widgets/GamepadWidget.svelte"

export const BUILTIN_COMPONENTS: Record<string, Component<any>> = {
  "widget:telemetry": TelemetryWidget,
  "widget:plot": PlotWidget,
  "widget:controls": ControlsWidget,
  "widget:joystick": JoystickWidget,
  "widget:logs": LogsWidget,
  "widget:gamepad": GamepadWidget,
  "navlet:workspaces": WorkspacesNavlet,
  "navlet:connection": ConnectionNavlet,
  "navlet:badge": BadgeNavlet,
}

export function getBuiltinComponent(
  type: "widget" | "navlet",
  builtin: string | undefined,
): Component<any> | undefined {
  if (!builtin) return undefined
  return BUILTIN_COMPONENTS[`${type}:${builtin}`]
}

const BASE_BUILTINS: DashboardComponent[] = [
  {
    id: "workspaces",
    name: "Workspaces",
    type: "navlet",
    builtin: "workspaces",
    component: WorkspacesNavlet,
  },
  {
    id: "connection",
    name: "Robot Status",
    type: "navlet",
    builtin: "connection",
    component: ConnectionNavlet,
  },
  {
    id: "badge",
    name: "Metric Badge",
    type: "navlet",
    builtin: "badge",
    component: BadgeNavlet,
    builtinConfig: { label: "Metric", topic: "telemetry" },
  },
  {
    id: "gamepad",
    name: "Gamepad",
    type: "widget",
    builtin: "gamepad",
    component: GamepadWidget,
    minW: 3,
    minH: 3,
  },
  {
    id: "builtin-logs",
    name: "Logs / Console",
    type: "widget",
    builtin: "logs",
    component: LogsWidget,
    builtinConfig: { title: "Logs", topic: "panels.logs" },
    minW: 3,
    minH: 2,
  },
  {
    id: "builtin-telemetry",
    name: "Telemetry / KPI",
    type: "widget",
    builtin: "telemetry",
    component: TelemetryWidget,
    builtinConfig: { title: "Telemetry", topic: "telemetry" },
    minW: 2,
    minH: 2,
  },
  {
    id: "builtin-plot",
    name: "Live Plot",
    type: "widget",
    builtin: "plot",
    component: PlotWidget,
    builtinConfig: { title: "Live Plot", topic: "telemetry", samples: 32 },
    minW: 3,
    minH: 2,
  },
  {
    id: "builtin-controls",
    name: "Controls / Actions",
    type: "widget",
    builtin: "controls",
    component: ControlsWidget,
    builtinConfig: { title: "Controls", actions: [] },
    minW: 2,
    minH: 2,
  },
  {
    id: "builtin-joystick",
    name: "Joystick",
    type: "widget",
    builtin: "joystick",
    component: JoystickWidget,
    builtinConfig: { title: "Joystick", topic: "drive" },
    minW: 2,
    minH: 2,
  },
]

function fromWidget(manifest: WidgetManifest, robotId: string): DashboardComponent {
  const custom = manifest.entry
    ? {
        entry: manifest.entry,
        mountName: manifest.mountName ?? "mount",
        topics: manifest.topics,
        robotId,
      }
    : undefined
  return {
    id: manifest.id,
    name: manifest.name,
    type: "widget",
    component: manifest.builtin ? getBuiltinComponent("widget", manifest.builtin) : undefined,
    builtin: manifest.builtin,
    builtinConfig: manifest.config,
    custom,
    minW: manifest.minW,
    minH: manifest.minH,
    maxW: manifest.maxW,
    maxH: manifest.maxH,
    topics: manifest.topics,
    fromManifest: true,
  }
}

function fromNavlet(manifest: NavletManifest, robotId: string): DashboardComponent {
  const custom = manifest.entry
    ? {
        entry: manifest.entry,
        mountName: manifest.mountName ?? "mount",
        topics: manifest.topics,
        robotId,
      }
    : undefined
  return {
    id: manifest.id,
    name: manifest.name,
    type: "navlet",
    component: manifest.builtin ? getBuiltinComponent("navlet", manifest.builtin) : undefined,
    builtin: manifest.builtin,
    builtinConfig: manifest.config,
    custom,
    topics: manifest.topics,
    fromManifest: true,
  }
}

class RegistryStore {
  entries = $state.raw<DashboardComponent[]>([...BASE_BUILTINS])
  templates = $state.raw<Template[]>([])
  robotId = $state.raw<string | null>(null)
  version = $state(0)

  getComponents(type?: "widget" | "navlet"): DashboardComponent[] {
    // Touch entries so callers re-run when the robot registry changes.
    const list = this.entries
    return type ? list.filter((c) => c.type === type) : list
  }

  getComponent(id: string, type?: "widget" | "navlet"): DashboardComponent | undefined {
    return this.entries.find((c) => c.id === id && (!type || c.type === type))
  }

  setRobot(robotId: string, _info: RobotInfo, manifest: RobotManifest) {
    const map = new Map<string, DashboardComponent>()
    for (const base of BASE_BUILTINS) map.set(`${base.type}:${base.id}`, { ...base })
    for (const widget of manifest.widgets) {
      map.set(`widget:${widget.id}`, fromWidget(widget, robotId))
    }
    for (const navlet of manifest.navlets) {
      map.set(`navlet:${navlet.id}`, fromNavlet(navlet, robotId))
    }
    this.entries = [...map.values()]
    this.templates = manifest.templates ?? []
    this.robotId = robotId
    global.allTemplates = this.templates
    this.version += 1
  }

  clearRobot() {
    this.entries = [...BASE_BUILTINS]
    this.templates = []
    this.robotId = null
    global.allTemplates = []
    this.version += 1
  }
}

export const registry = new RegistryStore()

export function getComponents(type?: "widget" | "navlet") {
  return registry.getComponents(type)
}

export function getComponent(id: string, type?: "widget" | "navlet") {
  return registry.getComponent(id, type)
}
