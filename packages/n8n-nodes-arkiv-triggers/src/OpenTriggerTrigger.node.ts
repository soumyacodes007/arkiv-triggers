// n8n Trigger node for OpenTrigger (`arkiv-triggers`):
// Verifies Svix-style v2 EIP-191 webhook signatures (`x-trg-timestamp` ±300s replay guard),
// deduplicates retries by `x-trg-event`, and emits normalized JSON into any n8n workflow.

import type { Hex } from "viem"
import { BoundedSet } from "../../../src/storage/lru"
import { WEBHOOK_HEADERS, verifyWebhook } from "../../../src/webhook"

export const OPEN_TRIGGER_NODE_DESCRIPTION = {
  displayName: "OpenTrigger",
  name: "openTrigger",
  group: ["trigger"],
  version: 1,
  description: "Receive verified Arkiv trigger and monitor events from OpenTrigger workers (EIP-191 + replay protection).",
  defaults: { name: "OpenTrigger" },
  inputs: [],
  outputs: ["main"],
  properties: [
    {
      displayName: "Trusted Worker Addresses",
      name: "trustedWorkers",
      type: "string",
      default: "",
      required: true,
      description: "Comma-separated 0x worker wallet addresses allowed to sign webhooks.",
    },
    {
      displayName: "Timestamp Tolerance (seconds)",
      name: "toleranceSec",
      type: "number",
      default: 300,
    },
    {
      displayName: "Accept Legacy v1 Signatures",
      name: "acceptLegacyV1",
      type: "boolean",
      default: false,
    },
  ],
} as const

export type TriggerHandleResult =
  | { accepted: true; duplicate: boolean; worker: Hex; version: "v1" | "v2"; eventId?: string; payload: Record<string, unknown> }
  | { accepted: false; status: 400 | 401; reason: string }

/** Pure webhook verification + deduplication handler usable by n8n `webhook()` runtime and tests. */
export async function handleWebhookTrigger(opts: {
  rawBody: string
  headers: Record<string, string | string[] | undefined>
  trustedWorkers: readonly Hex[]
  toleranceSec?: number
  nowSec?: number
  acceptLegacyV1?: boolean
  seenEvents?: BoundedSet<string>
}): Promise<TriggerHandleResult> {
  const verified = await verifyWebhook(opts.rawBody, opts.headers, opts.trustedWorkers, {
    toleranceSec: opts.toleranceSec ?? 300,
    nowSec: opts.nowSec,
    acceptLegacyV1: opts.acceptLegacyV1 ?? false,
  })
  if (!verified.ok) {
    return { accepted: false, status: 401, reason: verified.reason }
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(opts.rawBody)
  } catch {
    return { accepted: false, status: 400, reason: "invalid JSON webhook body" }
  }

  const rawEvent = opts.headers[WEBHOOK_HEADERS.event] ?? opts.headers[WEBHOOK_HEADERS.event.toUpperCase()]
  const eventId = Array.isArray(rawEvent) ? rawEvent[0] : rawEvent
  let duplicate = false
  if (eventId && opts.seenEvents) {
    if (opts.seenEvents.has(eventId)) duplicate = true
    else opts.seenEvents.add(eventId)
  }

  return {
    accepted: true,
    duplicate,
    worker: verified.worker,
    version: verified.version,
    eventId,
    payload,
  }
}
