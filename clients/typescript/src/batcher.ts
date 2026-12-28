import { validateBatchResponse, type BatchRequest, type BatchResponse } from "@panels/sdk"

export class BatchRequestError extends Error {
  status: number
  body: unknown
  constructor(message: string, status = 500, body?: unknown) {
    super(message)
    this.name = "BatchRequestError"
    this.status = status
    this.body = body
  }
}

export type BatchItem = BatchRequest & { id: string }

export interface RequestBatcherOptions {
  /** Coalescing window in milliseconds. */
  windowMs?: number
  /** Maximum unique requests per dispatch. */
  maxBatch?: number
  /** Sends the batch (or individual requests in fallback mode) and returns responses. */
  send: (requests: BatchItem[]) => Promise<BatchResponse[]>
}

interface PendingEntry {
  request: BatchItem
  key: string
  promise: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value !== "object") {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`
}

function stableBody(body: unknown): string {
  if (body === undefined) return ""
  if (typeof body === "string") return body
  try {
    return canonicalJson(body)
  } catch {
    return String(body)
  }
}

export function requestKey(req: Pick<BatchRequest, "method" | "path" | "body">): string {
  return `${(req.method ?? "GET").toUpperCase()} ${req.path} ${stableBody(req.body)}`
}

/**
 * Coalesces requests issued within a frame window (~16ms) into one round-trip
 * and deduplicates identical requests so N widgets asking for the same frame
 * produce exactly one network request.
 */
export class RequestBatcher {
  private windowMs: number
  private maxBatch: number
  private send: RequestBatcherOptions["send"]
  private pending = new Map<string, PendingEntry>()
  private inflight = new Map<string, Promise<unknown>>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private nextId = 0
  batchCalls = 0
  subrequestCount = 0

  constructor(options: RequestBatcherOptions) {
    this.windowMs = options.windowMs ?? 16
    this.maxBatch = options.maxBatch ?? 64
    this.send = options.send
  }

  enqueue<T = unknown>(req: Omit<BatchRequest, "id">): Promise<T> {
    const key = requestKey(req)
    const existingInflight = this.inflight.get(key)
    if (existingInflight) return existingInflight as Promise<T>

    const existingPending = this.pending.get(key)
    if (existingPending) return existingPending.promise as Promise<T>

    let resolve!: (v: unknown) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res
      reject = rej
    })
    const entry: PendingEntry = {
      request: { ...req, id: `b${++this.nextId}` },
      key,
      promise,
      resolve,
      reject,
    }
    this.pending.set(key, entry)
    // Track while in-flight too so late duplicate callers attach to the same promise.
    this.inflight.set(key, promise)
    void promise.finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key)
    }).catch(() => {})

    if (this.pending.size >= this.maxBatch) {
      void this.flush()
    } else {
      this.schedule()
    }
    return promise as Promise<T>
  }

  private schedule() {
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.windowMs)
  }

  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.pending.size === 0) return
    const batch = [...this.pending.values()]
    this.pending.clear()
    this.batchCalls += 1
    this.subrequestCount += batch.length

    let responses: BatchResponse[]
    try {
      responses = await this.send(batch.map((entry) => entry.request))
    } catch (error) {
      for (const entry of batch) {
        entry.reject(
          error instanceof Error ? error : new BatchRequestError(String(error)),
        )
      }
      return
    }

    const byId = new Map<string, BatchResponse>()
    responses.forEach((response, index) => {
      if (response?.id !== undefined) byId.set(String(response.id), response)
      else if (responses.length === batch.length) byId.set(String(batch[index].request.id), response)
    })

    for (const entry of batch) {
      const response = byId.get(entry.request.id)
      if (!response || !validateBatchResponse(response).valid) {
        entry.reject(
          new BatchRequestError(
            response ? "Invalid batch response" : `No batch response for ${entry.request.path}`,
            502,
            response,
          ),
        )
        continue
      }
      if (response.error || response.status >= 400 || response.status === 0) {
        entry.reject(
          new BatchRequestError(
            response.error ?? `Request failed with status ${response.status}`,
            response.status,
            response.body,
          ),
        )
        continue
      }
      entry.resolve(response.body)
    }
  }

  /** Test helper: flush immediately. */
  get pendingCount() {
    return this.pending.size
  }
}
