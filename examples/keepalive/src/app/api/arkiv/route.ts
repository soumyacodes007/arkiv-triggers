// Read relay for the browser. Forwards a small set of read-only JSON-RPC methods to Arkiv Tiramisu, adding the
// access key from the server environment, so the key never reaches a browser. POST only (other verbs get 405
// from Next). Writes are never relayed: they go from the wallet straight to the chain.

import { NextResponse } from 'next/server'


const UPSTREAM = 'https://rpc.tiramisu.db-chain.testnet.arkiv.network'
const ALLOWED = new Set([
  'arkiv_query',
  'arkiv_getBlockTiming',
  'eth_blockNumber',
  'eth_chainId',
  'eth_getBalance',
  'eth_getLogs',
  'eth_getBlockByNumber',
  'eth_getTransactionReceipt',
  'eth_call',
])
const MAX_BATCH = 20
const MAX_BYTES = 64 * 1024
const WINDOW_MS = 60_000
const MAX_PER_WINDOW = 120

// Per-IP request counter. Best effort: each serverless instance keeps its own, and a client can spoof
// x-forwarded-for behind some proxies. It stops casual abuse of the access key, not a determined one.
const hits = new Map<string, { n: number; reset: number }>()

function overLimit(ip: string): boolean {
  const now = Date.now()
  if (hits.size > 5_000) hits.clear()
  const h = hits.get(ip)
  if (!h || h.reset < now) {
    hits.set(ip, { n: 1, reset: now + WINDOW_MS })
    return false
  }
  h.n += 1
  return h.n > MAX_PER_WINDOW
}

function rpcError(status: number, code: number, message: string) {
  return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } })
}

export async function POST(req: Request) {
  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown'
  if (overLimit(ip)) return rpcError(429, -32005, 'Too many requests from this address. Wait a minute and try again.')

  const raw = await req.text()
  if (raw.length > MAX_BYTES) return rpcError(413, -32600, 'Request is too large.')

  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return rpcError(400, -32700, 'Request body is not valid JSON.')
  }

  const items: unknown[] = Array.isArray(body) ? body : [body]
  if (items.length === 0 || items.length > MAX_BATCH) {
    return rpcError(400, -32600, `A batch must hold 1 to ${MAX_BATCH} requests.`)
  }
  for (const item of items) {
    const method = typeof item === 'object' && item !== null ? (item as { method?: unknown }).method : undefined
    if (typeof method !== 'string' || !ALLOWED.has(method)) {
      return rpcError(403, -32601, `Method not allowed through the read relay: ${String(method)}`)
    }
  }

  const key = process.env.ARKIV_ACCESS_KEY
  if (!key) return rpcError(503, -32000, 'The read relay is not configured on this server.')

  let upstream: Response
  try {
    upstream = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-KEY': key },
      body: raw,
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    return rpcError(502, -32603, 'Could not reach the Arkiv node from the relay.')
  }

  return new NextResponse(await upstream.text(), {
    status: upstream.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}
