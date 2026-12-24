import type { TransportAdapter } from "@panels/sdk"

export type TopicHandler = (payload: unknown) => void

export interface TopicTransport {
  subscribe(topic: string, handler: TopicHandler): () => void
}

/**
 * Pure, testable visibility/subscription gate.
 *
 * A widget calls `subscribe()` regardless of visibility; the gate only attaches
 * to the underlying transport while the widget is visible and the robot is
 * online. Hiding/unmounting a widget unsubscribes its topics (and therefore
 * removes them from `client.context`), while reshowing it restores them.
 */
export class VisibilityTopicGate {
  private handlers = new Map<string, Set<TopicHandler>>()
  private registered = new Map<string, () => void>()
  private visible = true
  private disposed = false
  private listeners = new Set<(visible: boolean) => void>()

  constructor(
    private transportProvider: () => TopicTransport | null,
    private isOffline: () => boolean = () => false,
  ) {}

  get isVisible() {
    return this.visible
  }

  get topicCount() {
    return this.handlers.size
  }

  setVisible(visible: boolean) {
    if (this.disposed || this.visible === visible) return
    this.visible = visible
    if (visible) this.subscribeAll()
    else this.unsubscribeAll()
    for (const listener of [...this.listeners]) {
      try {
        listener(visible)
      } catch {
        // listener failures must not break visibility transitions
      }
    }
  }

  onVisibilityChange(listener: (visible: boolean) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  subscribe(topic: string, handler: TopicHandler): () => void {
    if (this.disposed) return () => {}
    let set = this.handlers.get(topic)
    if (!set) {
      set = new Set()
      this.handlers.set(topic, set)
    }
    set.add(handler)
    if (this.visible && !this.registered.has(topic)) this.registerTopic(topic)

    let active = true
    return () => {
      if (!active) return
      active = false
      const handlers = this.handlers.get(topic)
      if (!handlers) return
      handlers.delete(handler)
      if (handlers.size === 0) {
        this.handlers.delete(topic)
        this.unregisterTopic(topic)
      }
    }
  }

  /** Topics currently attached to the transport (visible + online). */
  activeTopics(): string[] {
    return [...this.registered.keys()]
  }

  /** Topics registered by the widget, regardless of visibility. */
  ownedTopics(): string[] {
    return [...this.handlers.keys()]
  }

  private registerTopic(topic: string) {
    if (this.disposed || !this.visible || this.isOffline() || this.registered.has(topic)) return
    const transport = this.transportProvider()
    if (!transport) return
    const fanout: TopicHandler = (payload) => {
      const set = this.handlers.get(topic)
      if (!set) return
      for (const handler of [...set]) {
        try {
          handler(payload)
        } catch {
          // one widget callback must not break the fan-out to other handlers
        }
      }
    }
    this.registered.set(topic, transport.subscribe(topic, fanout))
  }

  private unregisterTopic(topic: string) {
    const unsub = this.registered.get(topic)
    if (!unsub) return
    this.registered.delete(topic)
    try {
      unsub()
    } catch {
      // ignore teardown errors
    }
  }

  private subscribeAll() {
    for (const topic of this.handlers.keys()) this.registerTopic(topic)
  }

  private unsubscribeAll() {
    for (const topic of [...this.registered.keys()]) this.unregisterTopic(topic)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeAll()
    this.handlers.clear()
    this.listeners.clear()
  }

  /** Optional online/offline refresh hook. */
  refresh() {
    if (this.disposed) return
    if (this.visible && !this.isOffline()) this.subscribeAll()
    else this.unsubscribeAll()
  }
}

export type { TransportAdapter }
