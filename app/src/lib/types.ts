import type { Component } from "svelte"
import type {
  DeclarativeWidgetConfig,
  NavletManifest,
  WidgetManifest,
} from "@panels/sdk"

export type ComponentKind = "widget" | "navlet"

export type TemplateWidget = { widgetID: string }
export type TemplateWidgetGroup = {
  x: number
  y: number
  w: number
  h: number
  widgets: TemplateWidget[]
}
export type TemplateNavlet = { navletID: string }
export type Template = {
  name: string
  widgets: TemplateWidgetGroup[]
  navlets: TemplateNavlet[]
}

export type NotificationAction = {
  text: string
  task: () => void
}

export type Notification = {
  id: string
  text: string
  timestamp: number
  actions: NotificationAction[]
  read: boolean
  executedAction?: string
  level?: "info" | "warning" | "error"
}

export type CustomComponentSpec = {
  entry: string
  mountName: string
  topics?: string[]
  robotId?: string
}

export type BuiltinWidgetKind =
  | "telemetry"
  | "plot"
  | "controls"
  | "joystick"
  | "logs"
  | "gamepad"

export type BuiltinNavletKind = "workspaces" | "connection" | "badge"

export type DashboardComponent = {
  id: string
  name: string
  type: ComponentKind
  component?: Component<any>
  builtin?: string
  builtinConfig?: DeclarativeWidgetConfig
  custom?: CustomComponentSpec
  minW?: number
  minH?: number
  maxW?: number
  maxH?: number
  topics?: string[]
  /** True for robot-manifest supplied entries; cleared when switching robots. */
  fromManifest?: boolean
}

export type { WidgetManifest, NavletManifest }
