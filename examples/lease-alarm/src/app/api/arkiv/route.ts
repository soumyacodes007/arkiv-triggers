import { NextResponse } from "next/server";

// Server-side JSON-RPC relay to Arkiv Tiramisu. The browser tries Arkiv directly first and calls this
// only when the anonymous quota is rate-limited. The access key is read from the server environment
// and is never sent to the browser or echoed back.


const UPSTREAM = "https://rpc.tiramisu.db-chain.testnet.arkiv.network";
const MAX_BATCH = 20;
const ALLOWED = new Set([
  "arkiv_query",
  "arkiv_getBlockTiming",
  "eth_blockNumber",
  "eth_chainId",
  "eth_getBalance",
  "eth_getLogs",
  "eth_getBlockByNumber",
  "eth_getTransactionReceipt",
  "eth_call",
]);

function fail(status: number, message: string) {
  return NextResponse.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
}

export async function POST(req: Request) {
  const accessKey = process.env.ARKIV_ACCESS_KEY;
  if (!accessKey) return fail(503, "The relay is not configured on this server.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail(400, "The body must be a JSON-RPC request or batch.");
  }

  const calls: unknown[] = Array.isArray(body) ? body : [body];
  if (calls.length === 0 || calls.length > MAX_BATCH) {
    return fail(400, `A batch must hold 1 to ${MAX_BATCH} requests.`);
  }
  for (const call of calls) {
    const method = typeof call === "object" && call !== null ? (call as { method?: unknown }).method : undefined;
    if (typeof method !== "string" || !ALLOWED.has(method)) {
      return fail(403, `Method not allowed through the relay: ${typeof method === "string" ? method : "(none)"}`);
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(UPSTREAM, {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-KEY": accessKey },
      body: JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    return fail(502, "Arkiv could not be reached from the relay. Try again shortly.");
  }

  return new NextResponse(await upstream.text(), {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    },
  });
}
