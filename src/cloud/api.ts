// Thin authenticated HTTP Control-Plane API for OpenTrigger Cloud (Node-only).
// Serves:
//   GET  /v1/health
//   GET  /v1/runs
//   POST /v1/dlq/replay
//   GET  /v1/gas-tank/:tenantId
//   POST /v1/gas-tank/deposit
//
// Uses constant-time timingSafeEqual bearer auth on all routes except /v1/health.

import { timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { type DeliveryQueue, MAX_REPLAY_WINDOW_MS } from "../delivery/dlq"
import type { DepositSource, GasTankLedger } from "../policy/gas-tank"

export type CloudApiHandlerOptions = {
  /** Bearer API key protecting /v1/* routes (constant-time verified). */
  apiKey: string
  version?: string
  deliveryQueue?: DeliveryQueue
  gasTank?: GasTankLedger
  getStats?: () => Record<string, unknown>
  log?: (line: string) => void
}

const MAX_BODY_BYTES = 64 * 1024

function jsonSafe(val: unknown): unknown {
  if (typeof val === "bigint") return val.toString()
  if (Array.isArray(val)) return val.map(jsonSafe)
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = jsonSafe(v)
    return out
  }
  return val
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  })
  res.end(JSON.stringify(jsonSafe(body)))
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on("data", (c: Buffer) => {
      total += c.length
      if (total > MAX_BODY_BYTES) {
        req.destroy()
        reject(new Error("request body too large"))
        return
      }
      chunks.push(c)
    })
    req.on("end", () => {
      if (total === 0) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
      } catch {
        reject(new Error("invalid JSON body"))
      }
    })
    req.on("error", reject)
  })
}

export function verifyBearerToken(headerValue: string | string[] | undefined, expectedKey: string): boolean {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue
  if (!raw || !expectedKey) return false
  const m = raw.match(/^Bearer\s+(.+)$/i)
  if (!m) return false
  const a = Buffer.from(m[1]!.trim(), "utf8")
  const b = Buffer.from(expectedKey, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function createCloudApiHandler(opts: CloudApiHandlerOptions) {
  const version = opts.version ?? "arkiv-triggers/0.4.0"

  return async function handleCloudApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const path = url.pathname
    if (!path.startsWith("/v1/")) return false

    const method = (req.method ?? "GET").toUpperCase()

    // Public liveness check for load balancers
    if (method === "GET" && path === "/v1/health") {
      sendJson(res, 200, { ok: true, version, stats: opts.getStats?.() ?? {} })
      return true
    }

    // All other /v1/* routes require valid Bearer token
    if (!verifyBearerToken(req.headers.authorization, opts.apiKey)) {
      sendJson(res, 401, { error: "unauthorized" })
      return true
    }

    if (method === "GET" && path === "/v1/runs") {
      const tenantId = url.searchParams.get("tenantId") ?? undefined
      const deliveryCounts = opts.deliveryQueue
        ? await opts.deliveryQueue.counts(tenantId)
        : { pending: 0, succeeded: 0, dlq: 0 }
      sendJson(res, 200, { ok: true, deliveryCounts, stats: opts.getStats?.() ?? {} })
      return true
    }

    if (method === "POST" && path === "/v1/dlq/replay") {
      if (!opts.deliveryQueue) {
        sendJson(res, 503, { error: "delivery queue not configured" })
        return true
      }
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message })
        return true
      }
      const sinceMs = typeof body.since === "number" ? body.since : Date.parse(String(body.since ?? ""))
      const untilMs = typeof body.until === "number" ? body.until : Date.parse(String(body.until ?? ""))
      if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs)) {
        sendJson(res, 400, { error: "since and until must be valid ISO timestamps or epoch ms" })
        return true
      }
      if (untilMs < sinceMs) {
        sendJson(res, 400, { error: "until must be >= since" })
        return true
      }
      if (untilMs - sinceMs > MAX_REPLAY_WINDOW_MS) {
        sendJson(res, 400, { error: "replay window cannot exceed 14 days" })
        return true
      }
      const result = await opts.deliveryQueue.replayWindow({
        sinceMs,
        untilMs,
        tenantId: typeof body.tenantId === "string" ? body.tenantId : undefined,
        workflowKey: typeof body.workflowKey === "string" ? (body.workflowKey as `0x${string}`) : undefined,
      })
      opts.log?.(`cloud api replay queued=${result.queued} skipped=${result.skippedSucceeded}`)
      sendJson(res, 200, { ok: true, ...result })
      return true
    }

    const gasTankMatch = path.match(/^\/v1\/gas-tank\/([^/]+)$/)
    if (method === "GET" && gasTankMatch) {
      if (!opts.gasTank) {
        sendJson(res, 503, { error: "gas tank not configured" })
        return true
      }
      const tenantId = decodeURIComponent(gasTankMatch[1]!)
      const balance = await opts.gasTank.getBalance(tenantId)
      sendJson(res, 200, { ok: true, balance })
      return true
    }

    if (method === "POST" && path === "/v1/gas-tank/deposit") {
      if (!opts.gasTank) {
        sendJson(res, 503, { error: "gas tank not configured" })
        return true
      }
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message })
        return true
      }
      const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : ""
      if (!tenantId) {
        sendJson(res, 400, { error: "tenantId is required" })
        return true
      }
      let amountWei: bigint
      try {
        amountWei = BigInt(String(body.amountWei ?? "0"))
      } catch {
        sendJson(res, 400, { error: "amountWei must be an integer string" })
        return true
      }
      if (amountWei <= 0n) {
        sendJson(res, 400, { error: "amountWei must be > 0" })
        return true
      }
      const sourceRaw = String(body.source ?? "glm")
      const source: DepositSource = sourceRaw === "stripe" || sourceRaw === "usdc" || sourceRaw === "glm" ? sourceRaw : "glm"
      const entry = await opts.gasTank.deposit(tenantId, amountWei, {
        source,
        ref: typeof body.ref === "string" ? body.ref : undefined,
      })
      const balance = await opts.gasTank.getBalance(tenantId)
      sendJson(res, 200, { ok: true, entry, balance })
      return true
    }

    sendJson(res, 404, { error: "not found" })
    return true
  }
}
