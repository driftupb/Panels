// The app's HTTP transport is now implemented by @panels/client.
// This wrapper keeps the existing app-facing class name and injectable options.
export {
  PanelsClient as HttpTransport,
  normalizeAddress,
  toWebSocketUrl,
  type PanelsClientOptions as HttpTransportOptions,
} from "@panels/client"
