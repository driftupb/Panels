import { sveltekit } from "@sveltejs/kit/vite"
import type { Plugin } from "vite"
import { defineConfig } from "vitest/config"
import dgram from "node:dgram"
import { readFileSync } from "node:fs"

const appVersion = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8")).version

interface Beacon {
  t?: string
  id: string
  name: string
  port: number
  host?: string
  path?: string
  protocolVersion?: number
  assetsVersion?: string
  auth?: { mode?: string }
  authMode?: string
  icon?: string
  description?: string
  transport?: string
  capabilities?: Record<string, boolean>
  limits?: { maxConcurrentRequests: number; maxTelemetryHz: number }
  ttlMs?: number
}

/**
 * Dev-only LAN discovery bridge.
 *
 * The native Tauri backend owns the real UDP/mDNS listeners. When the app runs
 * in a browser against the Vite dev server, this listener receives the very
 * same UDP beacon packets and exposes them through `/api/discover` so LAN
 * discovery can be exercised end-to-end without a native shell.
 */
function devDiscoveryPlugin(): Plugin {
  const port = Number(process.env.PANELS_DISCOVERY_PORT || 47777)
  const ttlDefault = Number(process.env.PANELS_DISCOVERY_TTL_MS || 2500)
  const forgetMs = Number(process.env.PANELS_DISCOVERY_FORGET_MS || 30000)
  const entries = new Map<string, Beacon & { address: string; lastSeen: number; ttlMs: number }>()

  function parseBeacon(packet: Buffer, rinfo: { address: string }): boolean {
    try {
      const data = JSON.parse(packet.toString("utf8")) as Beacon
      if (!data || typeof data.id !== "string" || typeof data.port !== "number") return false
      const host = data.host && data.host !== "0.0.0.0" ? data.host : rinfo.address
      const path = data.path ?? ""
      entries.set(data.id, {
        ...data,
        address: `http://${host}:${data.port}${path}`,
        lastSeen: Date.now(),
        ttlMs: Number(data.ttlMs ?? ttlDefault),
      })
      return true
    } catch {
      return false
    }
  }

  return {
    name: "panels-dev-discovery",
    configureServer(server) {
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true })
      socket.on("message", (msg, rinfo) => {
        parseBeacon(msg, rinfo)
      })
      socket.on("error", () => {
        // Another dev server may already own the port; keep the app usable.
      })
      try {
        socket.bind(port, "0.0.0.0")
      } catch {
        // ignore
      }

      server.middlewares.use("/api/discover", (req, res) => {
        if (req.method === "POST" && req.url === "/reset") {
          entries.clear()
          res.setHeader("content-type", "application/json")
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (req.method === "POST" && req.url === "/ingest") {
          let body = ""
          req.on("data", (chunk) => (body += chunk))
          req.on("end", () => {
            try {
              parseBeacon(Buffer.from(body), { address: "127.0.0.1" })
              res.setHeader("content-type", "application/json")
              res.end(JSON.stringify({ ok: true }))
            } catch {
              res.statusCode = 400
              res.end(JSON.stringify({ ok: false }))
            }
          })
          return
        }
        const now = Date.now()
        const list = []
        for (const [id, entry] of entries) {
          const age = now - entry.lastSeen
          if (age > forgetMs) {
            entries.delete(id)
            continue
          }
          list.push({
            id,
            name: entry.name,
            address: entry.address,
            transport: entry.transport ?? "http",
            assetsVersion: entry.assetsVersion,
            authMode: entry.auth?.mode ?? entry.authMode ?? "none",
            icon: entry.icon,
            description: entry.description,
            capabilities: entry.capabilities,
            limits: entry.limits,
            online: age <= entry.ttlMs,
            lastSeen: entry.lastSeen,
            source: "udp",
          })
        }
        res.setHeader("content-type", "application/json")
        res.setHeader("cache-control", "no-store")
        res.end(JSON.stringify({ robots: list }))
      })

      server.httpServer?.once("close", () => {
        try {
          socket.close()
        } catch {
          // ignore
        }
      })
    },
  }
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  plugins: [sveltekit(), devDiscoveryPlugin()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: false,
  },
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
})
