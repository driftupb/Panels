import type { Notification, NotificationAction } from "$lib/types"

let nextNotificationId = 0
const MAX_HISTORY = 100

class NotificationsManager {
  data: Notification[] = $state([])

  private push(
    text: string,
    actions: NotificationAction[],
    level: "info" | "warning" | "error" = "info",
  ) {
    const id = `notification-${++nextNotificationId}`
    this.data.push({
      id,
      text,
      timestamp: Date.now(),
      actions,
      read: false,
      level,
    })
    if (this.data.length > MAX_HISTORY) {
      const index = this.data.findIndex(
        (notification) => notification.actions.length === 0 || notification.executedAction,
      )
      if (index !== -1) this.data.splice(index, 1)
    }
    return id
  }

  add(text: string, level: "info" | "warning" | "error" = "info") {
    return this.push(text, [], level)
  }

  addAction(text: string, actions: NotificationAction[]) {
    return this.push(text, actions)
  }

  remove(id: string) {
    const index = this.data.findIndex((notification) => notification.id === id)
    if (index !== -1) this.data.splice(index, 1)
  }

  dismiss(id: string) {
    const notification = this.data.find((it) => it.id === id)
    if (notification) notification.executedAction = "Dismiss"
  }

  markActionExecuted(id: string, action: string) {
    const notification = this.data.find((it) => it.id === id)
    if (notification) notification.executedAction = action
  }

  markAllRead() {
    for (const notification of this.data) notification.read = true
  }

  clear() {
    this.data = this.data.filter(
      (notification) => notification.actions.length > 0 && !notification.executedAction,
    )
  }
}

export class GlobalState {
  notificationsManager = new NotificationsManager()
  isPrepared = $state(true)
  isConnected = $state(true)

  notifications = $derived(this.notificationsManager.data)
  unreadNotifications = $derived(
    this.notificationsManager.data.filter((notification) => !notification.read).length,
  )
  allTemplates = $state<import("$lib/types").Template[]>([])
}

export const global = new GlobalState()
