// Webhook receiver. Server side only.
// A worker POSTs the job's body, signs the exact bytes with its wallet key, and puts the signature in
// the x-trg-sig header. We verify before we trust anything in the request.
import { NextResponse } from "next/server"
import { verifyWebhook, WEBHOOK_HEADERS, type WebhookBody } from "arkiv-triggers"
import type { Hex } from "viem"

const MAX_BODY_BYTES = 16 * 1024

/**
 * Replay guard. This is an in-memory Set, which is fine for an example: it is lost on restart and not
 * shared between server instances. A real receiver should keep this in a database with an expiry.
 */
const seen = new Set<string>()
const MAX_SEEN = 10_000

/** Worker addresses we trust, from TRUSTED_WORKERS (comma separated). Anything else is refused. */
function trustedWorkers(): Hex[] {
  return (process.env.TRUSTED_WORKERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^0x[0-9a-fA-F]{40}$/.test(s)) as Hex[]
}

function refuse(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status })
}

export async function POST(req: Request) {
  // 1. Read the raw bytes. The signature covers exactly this text, so do not re-serialise it.
  const raw = await req.text()
  if (raw.length > MAX_BODY_BYTES) return refuse(413, "body too large")

  // 2. Verify. Anything unsigned, malformed or signed by an untrusted worker is refused.
  const trusted = trustedWorkers()
  if (trusted.length === 0) {
    console.error("[hook] TRUSTED_WORKERS is empty: refusing every request")
    return refuse(401, "no trusted workers configured")
  }
  const check = await verifyWebhook(raw, req.headers.get(WEBHOOK_HEADERS.signature), trusted)
  if (!check.ok) {
    console.warn("[hook] refused:", check.reason)
    return refuse(401, check.reason)
  }

  // 3. Only now parse the body. It is signed by a trusted worker, so it is what the worker sent.
  let body: WebhookBody
  try {
    body = JSON.parse(raw) as WebhookBody
  } catch {
    return refuse(400, "signed body is not valid JSON")
  }

  // The x-trg-event header is NOT covered by the signature, so it is not used for de-duplication: a
  // replayer could change it. The body's `event` field is inside the signed bytes, so it is the key.
  const eventHeader = req.headers.get(WEBHOOK_HEADERS.event)
  if (eventHeader && eventHeader !== body.event) return refuse(400, "event header does not match the signed body")

  // 4. Replay: a delivery we already handled gets 200 and nothing else happens.
  if (seen.has(body.event)) {
    console.log("[hook] duplicate delivery ignored:", body.event)
    return NextResponse.json({ ok: true, duplicate: true }, { status: 200 })
  }
  if (seen.size >= MAX_SEEN) seen.delete(seen.values().next().value as string)
  seen.add(body.event)

  // 5. Act. This example only logs. Your real handler goes here.
  console.log("[hook] verified delivery from", check.worker, body)
  return NextResponse.json({ ok: true, worker: check.worker, rule: body.rule }, { status: 200 })
}

export async function GET() {
  return refuse(405, "send a signed POST")
}
