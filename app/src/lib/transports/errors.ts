export class HttpError extends Error {
  status: number
  body: unknown
  constructor(status: number, body: unknown, message?: string) {
    super(message ?? `HTTP ${status}`)
    this.name = "HttpError"
    this.status = status
    this.body = body
  }
}

export type AuthErrorKind = "key" | "account" | "unauthorized"

export class AuthError extends Error {
  kind: AuthErrorKind
  status?: number
  constructor(kind: AuthErrorKind, message?: string, status = 401) {
    super(message ?? (kind === "key" ? "API key required" : "Login required"))
    this.name = "AuthError"
    this.kind = kind
    this.status = status
  }
}

export class NetworkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "NetworkError"
  }
}

export class RequestTimeoutError extends Error {
  constructor(ms: number) {
    super(`Request timed out after ${ms}ms`)
    this.name = "RequestTimeoutError"
  }
}
