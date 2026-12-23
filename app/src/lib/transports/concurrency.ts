interface Waiter {
  task: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

/**
 * FIFO concurrency limiter used for API calls, batch requests and asset
 * downloads. Embedded robots expose a tiny socket budget via
 * `limits.maxConcurrentRequests`; nothing may exceed it.
 */
export class ConcurrencyLimiter {
  private limit: number
  private active = 0
  private queue: Waiter[] = []
  private peak = 0

  constructor(limit = 6) {
    this.limit = Math.max(1, Math.floor(limit))
  }

  get max() {
    return this.limit
  }

  get activeCount() {
    return this.active
  }

  get pendingCount() {
    return this.queue.length
  }

  get peakCount() {
    return this.peak
  }

  setLimit(limit: number) {
    const next = Math.max(1, Math.floor(limit))
    const increased = next > this.limit
    this.limit = next
    if (increased) this.drain()
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ task, resolve: resolve as (v: unknown) => void, reject })
      this.drain()
    })
  }

  private drain() {
    while (this.active < this.limit && this.queue.length > 0) {
      const waiter = this.queue.shift()!
      this.active += 1
      if (this.active > this.peak) this.peak = this.active
      Promise.resolve()
        .then(waiter.task)
        .then(
          (value) => waiter.resolve(value),
          (error) => waiter.reject(error),
        )
        .finally(() => {
          this.active -= 1
          this.drain()
        })
    }
  }

  /** Test/diagnostics helper: wait until the queue is empty and all tasks settled. */
  async idle() {
    while (this.active > 0 || this.queue.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
}
