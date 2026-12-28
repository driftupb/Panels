import http from "node:http"
import dgram from "node:dgram"
import zlib from "node:zlib"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { WebSocketServer, type WebSocket } from "ws"
import { buildBeacon, PanelsRobot, type PanelsServerOptions, type PanelsWsSocket } from "./server.ts"

export interface PanelsDiscoveryOptions {
  enabled?: boolean
  port?: number
  /** Optional URL path prefix advertised in the beacon. */
  path?: string
  targetAddress?: string
  intervalMs?: number
  ttlMs?: number
}

export interface PanelsNodeServerOptions extends Omit<PanelsServerOptions, "compress"> {
  host?: string
  port?: number
  /** Enable WebSocket even if capabilities.ws is true (default true). */
  ws?: boolean
  discovery?: PanelsDiscoveryOptions
  compress?: PanelsServerOptions["compress"]
}

export interface RunningPanelsServer {
  robot: PanelsRobot
  httpServer: http.Server
  port: number
  host: string
  url: string
  close(): Promise<void>
}

function wrapWebSocket(ws: WebSocket): PanelsWsSocket {
  return {
    send(data: string) {
      if (ws.readyState === ws.OPEN) ws.send(data)
    },
    close(code?: number, reason?: string) {
      try {
        ws.close(code, reason)
      } catch {
        // ignore
      }
    },
    onMessage(handler) {
      ws.on("message", (raw) => handler(String(raw)))
    },
    onClose(handler) {
      ws.on("close", handler)
      ws.on("error", handler)
    },
  }
}

/**
 * Start a full HTTP (+ optional WebSocket and UDP discovery) Panels robot server.
 */
export async function startPanelsNodeServer(options: PanelsNodeServerOptions): Promise<RunningPanelsServer> {
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? 4100
  const compress = options.compress ?? {
    gzip: (data: Uint8Array) => zlib.gzipSync(data),
    br: (data: Uint8Array) => zlib.brotliCompressSync(data),
  }
  const robot = new PanelsRobot({ ...options, compress })

  const httpServer = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const method = (req.method ?? "GET").toUpperCase()
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) headers.set(key, value.join(", "))
        else if (value !== undefined) headers.set(key, value)
      }
      const url = `http://${req.headers.host ?? `${host}:${port}`}${req.url ?? "/"}`
      const request = new Request(url, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks),
      })
      const response = await robot.handle(request)
      res.statusCode = response.status
      response.headers.forEach((value, key) => res.setHeader(key, value))
      const buffer = Buffer.from(await response.arrayBuffer())
      res.end(buffer)
    } catch (error) {
      res.statusCode = 500
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
  })

  const wsEnabled = options.ws ?? true
  const wss = new WebSocketServer({ noServer: true })
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost")
    if (url.pathname !== "/panels/v1/ws" || !wsEnabled) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      robot.attachWebSocket(wrapWebSocket(ws))
    })
  })

  httpServer.listen(port, host)
  await once(httpServer, "listening")
  const actualPort = (httpServer.address() as AddressInfo).port

  let udp: dgram.Socket | null = null
  const discovery = options.discovery
  if (discovery?.enabled !== false) {
    udp = dgram.createSocket("udp4")
    const discoveryPort = discovery?.port ?? 47777
    const target = discovery?.targetAddress ?? "127.0.0.1"
    const intervalMs = discovery?.intervalMs ?? 500
    const ttlMs = discovery?.ttlMs ?? 2500
    const sendBeacon = () => {
      try {
        const packet = Buffer.from(
          JSON.stringify(
            buildBeacon(robot.getInfo(), {
              port: actualPort,
              host: host === "0.0.0.0" ? "127.0.0.1" : host,
              ttlMs,
              path: discovery?.path,
            }),
          ),
        )
        udp?.send(packet, discoveryPort, target)
      } catch {
        // best effort; discovery failures must never break the robot
      }
    }
    const timer = setInterval(sendBeacon, intervalMs)
    udp.on("close", () => clearInterval(timer))
    udp.bind(() => sendBeacon())
  }

  const close = async () => {
    if (udp) {
      try {
        udp.close()
      } catch {
        // ignore
      }
      udp = null
    }
    for (const client of wss.clients) {
      try {
        client.terminate()
      } catch {
        // ignore
      }
    }
    wss.close()
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
      setTimeout(resolve, 300).unref?.()
    })
  }

  return {
    robot,
    httpServer,
    port: actualPort,
    host,
    url: `http://${host}:${actualPort}`,
    close,
  }
}
