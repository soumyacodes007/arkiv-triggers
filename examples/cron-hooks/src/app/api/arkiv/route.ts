// Read relay for Arkiv JSON-RPC. Server side only.
// The browser uses this only when a direct call to Arkiv fails (for example, rate limiting). The access
// key ARKIV_ACCESS_KEY lives in the server environment and is never sent to the browser.
import { NextResponse } from "next/server"

const UPSTREAM = "https://rpc.tiramisu.db-chain.testnet.arkiv.network"
const MAX_BATCH = 20
const MAX_BYTES = 64 * 1024

// Reads only. Anything that writes or signs is refused.
const ALLOWED_METHODS = new Set([
  "arkiv_query",
  "arkiv_getBlockTiming",
  "eth_blockNumber",
  "eth_chainId",
  "eth_getBalance",
  "eth_getLogs",
  "eth_getBlockByNumber",
  "eth_getTransactionReceipt",
  "eth_call",
])

type RpcRequest = { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown }

function rpcError(id: unknown, status: number, code: number, message: string) {
  return NextResponse.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { status })
}

export async function POST(req: Request) {
  const accessKey = process.env.ARKIV_ACCESS_KEY
  if (!accessKey) {
    return rpcError(null, 503, -32000, "The relay has no access key configured, so it is unavailable.")
  }

  const text = await req.text()
  if (text.length > MAX_BYTES) return rpcError(null, 413, -32600, "request body too large")

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return rpcError(null, 400, -32700, "body is not valid JSON")
  }

  const calls: unknown[] = Array.isArray(body) ? body : [body]
  if (calls.length === 0) return rpcError(null, 400, -32600, "empty request")
  if (calls.length > MAX_BATCH) return rpcError(null, 400, -32600, `at most ${MAX_BATCH} calls per batch`)

  // Check every call before anything is forwarded: one refused method refuses the whole batch.
  for (const c of calls) {
    const call = (typeof c === "object" && c !== null ? c : {}) as RpcRequest
    if (typeof call.method !== "string" || !ALLOWED_METHODS.has(call.method)) {
      const name = typeof call.method === "string" ? call.method : "(none)"
      return rpcError(call.id, 403, -32601, `method ${name} is not allowed through the relay`)
    }
  }

  try {
    const upstream = await fetch(UPSTREAM, {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-KEY": accessKey },
      body: text,
      cache: "no-store",
    })
    const payload = await upstream.text()
    return new NextResponse(payload, {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
    })
  } catch {
    return rpcError(null, 502, -32603, "could not reach Arkiv from the relay")
  }
}

export async function GET() {
  return NextResponse.json({ ok: false, error: "send a JSON-RPC POST" }, { status: 405 })
}
