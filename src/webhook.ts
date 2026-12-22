// Signed webhooks (Svix-pattern replay protection + multi-key rotation).
//
// v2 signs `${eventId}.${timestamp}.${rawBody}` with EIP-191 and sends:
//   x-trg-event     (stable across retries & DLQ replays)
//   x-trg-timestamp (unix seconds; default tolerance ±300s)
//   x-trg-sig       ("v2,<eip191_sig>" — space-separated when rotating keys)
//
// Legacy v1 verification (signature string over rawBody only) remains supported for backwards compatibility.

import { type Hex, isAddressEqual, recoverMessageAddress } from "viem"

export const WEBHOOK_HEADERS = {
  signature: "x-trg-sig",
  timestamp: "x-trg-timestamp",
  worker: "x-trg-worker",
  rule: "x-trg-rule",
  /** The same for every retry of one firing, so receivers can drop duplicates. */
  event: "x-trg-event",
} as const

export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300

/** What a worker POSTs. `test` is true only for "Send test" messages from the dashboard or CLI. */
export type WebhookBody = {
  event: string
  rule: Hex
  ruleName?: string
  trigger: "expire" | "block"
  target?: Hex
  deadline: string
  firedAt: string
  message?: string
  worker: Hex
  test?: boolean
}

export type VerifyResult = { ok: true; worker: Hex; version: "v1" | "v2" } | { ok: false; reason: string }

export type VerifyWebhookOptions = {
  /** Max allowed clock skew / replay age in seconds. Default: 300 (5 minutes). */
  toleranceSec?: number
  /** Current unix timestamp in seconds (for deterministic tests). */
  nowSec?: number
  /** Accept legacy v1 raw-body signatures if header lacks `v2,` prefix. Default: false. */
  acceptLegacyV1?: boolean
}

/** Canonical signed string for v2 webhooks (Svix pattern). */
export function canonicalWebhookMessage(eventId: string, timestampSec: number | string, rawBody: string): string {
  return `${eventId}.${timestampSec}.${rawBody}`
}

/** Signs a v2 webhook using one or more signers (space-separated for zero-downtime key rotation). */
export async function signWebhook(
  eventId: string,
  timestampSec: number,
  rawBody: string,
  signers: readonly { signMessage(args: { message: string }): Promise<Hex> }[],
): Promise<string> {
  const message = canonicalWebhookMessage(eventId, timestampSec, rawBody)
  const parts = await Promise.all(signers.map(async (s) => `v2,${await s.signMessage({ message })}`))
  return parts.join(" ")
}

function readHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target) continue
    return Array.isArray(v) ? v[0] : v
  }
  return undefined
}

/**
 * Verifies a signed webhook request.
 * - Preferred v2 call: `verifyWebhook(rawBody, headers, trustedWorkers, opts)`
 * - Legacy v1 call: `verifyWebhook(rawBody, signatureHeader, trustedWorkers)`
 */
export async function verifyWebhook(
  body: string,
  headersOrSig: Record<string, string | string[] | undefined> | string | null | undefined,
  trusted: readonly Hex[],
  opts: VerifyWebhookOptions = {},
): Promise<VerifyResult> {
  // Legacy v1 path: caller passed raw signature string (or null/undefined).
  if (headersOrSig === null || headersOrSig === undefined || typeof headersOrSig === "string") {
    if (!headersOrSig) return { ok: false, reason: `missing ${WEBHOOK_HEADERS.signature} header` }
    return verifyLegacyV1(body, headersOrSig, trusted)
  }

  // v2 path: caller passed HTTP headers map.
  const sigHeader = readHeader(headersOrSig, WEBHOOK_HEADERS.signature)
  if (!sigHeader) return { ok: false, reason: `missing ${WEBHOOK_HEADERS.signature} header` }

  const tokens = sigHeader.trim().split(/\s+/).filter(Boolean)
  const v2Sigs = tokens.filter((t) => t.startsWith("v2,")).map((t) => t.slice(3))

  if (v2Sigs.length === 0) {
    if (opts.acceptLegacyV1) return verifyLegacyV1(body, tokens[0], trusted)
    return { ok: false, reason: "missing v2 signature prefix" }
  }

  const tsRaw = readHeader(headersOrSig, WEBHOOK_HEADERS.timestamp)
  if (!tsRaw || !/^\d+$/.test(tsRaw.trim())) {
    return { ok: false, reason: `missing or invalid ${WEBHOOK_HEADERS.timestamp} header` }
  }
  const ts = Number(tsRaw.trim())
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const tolerance = opts.toleranceSec ?? DEFAULT_WEBHOOK_TOLERANCE_SEC
  if (Math.abs(nowSec - ts) > tolerance) {
    return { ok: false, reason: `webhook timestamp outside tolerance window (${tolerance}s)` }
  }

  const eventId = readHeader(headersOrSig, WEBHOOK_HEADERS.event)
  if (!eventId) return { ok: false, reason: `missing ${WEBHOOK_HEADERS.event} header` }

  const canonical = canonicalWebhookMessage(eventId, ts, body)
  let lastSigner: Hex | undefined
  for (const sig of v2Sigs) {
    try {
      const signer = await recoverMessageAddress({ message: canonical, signature: sig as Hex })
      lastSigner = signer
      if (trusted.some((t) => isAddressEqual(t, signer))) {
        return { ok: true, worker: signer, version: "v2" }
      }
    } catch {
      // Keep checking remaining rotated signatures.
    }
  }
  if (lastSigner) return { ok: false, reason: `signed by ${lastSigner}, which is not a trusted worker` }
  return { ok: false, reason: "malformed signature" }
}

async function verifyLegacyV1(body: string, signature: string, trusted: readonly Hex[]): Promise<VerifyResult> {
  let signer: Hex
  try {
    signer = await recoverMessageAddress({ message: body, signature: signature as Hex })
  } catch {
    return { ok: false, reason: "malformed signature" }
  }
  if (!trusted.some((t) => isAddressEqual(t, signer))) return { ok: false, reason: `signed by ${signer}, which is not a trusted worker` }
  return { ok: true, worker: signer, version: "v1" }
}
