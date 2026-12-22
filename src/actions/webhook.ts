// The webhook action: Svix-grade v2 signed POST with DNS-rebinding-safe SSRF protection,
// response body caps, socket cleanup, jittered retries, clamped Retry-After, and circuit breaking.

import { assertPublicUrl, safeHttpPost } from "../delivery/http-client"
import { fillMessage } from "../schema"
import { WEBHOOK_HEADERS, type WebhookBody, signWebhook } from "../webhook"
import type { ActionContext, ActionRunner } from "./types"

export { assertPublicUrl }

const TIMEOUT_MS = 10_000
/** All attempts of one firing together, well inside the 60 s claim lease. */
const BUDGET_MS = 30_000
const JITTER_DELTA = 0.2

function jitter(ms: number): number {
  const factor = 1 + (Math.random() * 2 - 1) * JITTER_DELTA
  return Math.max(0, Math.round(ms * factor))
}

function parseRetryAfterMs(headerVal: string | string[] | null | undefined, baseMs: number): number {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal
  if (!raw) return jitter(baseMs)
  const secs = Number(raw.trim())
  if (!Number.isFinite(secs) || secs <= 0) return jitter(baseMs)
  // Clamp Retry-After strictly to [baseMs, baseMs * 2] so a hostile receiver cannot stall the worker.
  return Math.min(baseMs * 2, Math.max(baseMs, secs * 1000))
}

export function webhookBody(ctx: ActionContext, test = false): WebhookBody {
  const { rule } = ctx
  return {
    event: ctx.eventId,
    rule: rule.key,
    ruleName: rule.name,
    trigger: rule.trigger.on,
    target: rule.trigger.on === "expire" ? rule.trigger.target : undefined,
    deadline: ctx.deadline.toString(),
    firedAt: ctx.firedAt.toString(),
    message: rule.message
      ? fillMessage(rule.message, { entity: rule.trigger.on === "expire" ? rule.trigger.target : "-", time: ctx.timeText, rule: rule.name ?? rule.key })
      : undefined,
    worker: ctx.account.address,
    ...(test ? { test: true } : {}),
  }
}

export const runWebhook: ActionRunner = async (ctx) => {
  const url = ctx.rule.url
  if (!url) return { ok: false, result: { error: "the rule has no url" } }

  const endpointKey = new URL(url).origin + new URL(url).pathname
  if (ctx.circuitBreaker && !ctx.circuitBreaker.canAttempt(endpointKey)) {
    return { ok: false, result: { error: "endpoint circuit breaker is open", attempts: 0 } }
  }

  const useSafeHttp = ctx.useSafeHttp !== false && ctx.fetch === globalThis.fetch
  if (!useSafeHttp && !ctx.allowLocal) {
    try {
      await assertPublicUrl(url)
    } catch (e) {
      return { ok: false, result: { error: (e as Error).message, attempts: 0 } }
    }
  }

  const body = JSON.stringify(webhookBody(ctx))
  const timestamp = Math.floor(Date.now() / 1000)
  const signers = [
    ctx.signer ?? ctx.account,
    ...(ctx.rotatingSigners ?? []),
  ]
  const signature = await signWebhook(ctx.eventId, timestamp, body, signers)
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [WEBHOOK_HEADERS.signature]: signature,
    [WEBHOOK_HEADERS.timestamp]: String(timestamp),
    [WEBHOOK_HEADERS.worker]: ctx.account.address,
    [WEBHOOK_HEADERS.rule]: ctx.rule.key,
    [WEBHOOK_HEADERS.event]: ctx.eventId,
  }

  const tries = Math.max(1, (ctx.rule.retries ?? 3) + 1)
  const begun = Date.now()
  let last: { code?: number; error?: string; latencyMs?: number } = {}
  let attempt = 1

  for (; attempt <= tries; attempt++) {
    const started = Date.now()
    let retryAfterHeader: string | string[] | null | undefined
    let status = 0
    try {
      if (useSafeHttp) {
        const res = await safeHttpPost(url, {
          headers,
          body,
          timeoutMs: TIMEOUT_MS,
          allowLocal: ctx.allowLocal,
        })
        status = res.status
        retryAfterHeader = res.headers["retry-after"]
        last = { code: status, latencyMs: Date.now() - started }
        if (res.ok) {
          ctx.circuitBreaker?.recordSuccess(endpointKey)
          return { ok: true, result: { ...last, attempts: attempt } }
        }
      } else {
        const res = await ctx.fetch(url, {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
        try {
          status = res.status
          retryAfterHeader = res.headers.get("retry-after")
          last = { code: status, latencyMs: Date.now() - started }
          if (res.ok) {
            ctx.circuitBreaker?.recordSuccess(endpointKey)
            return { ok: true, result: { ...last, attempts: attempt } }
          }
        } finally {
          // Always drain/cancel response body to avoid undici socket pool leaks.
          await res.body?.cancel().catch(() => {})
        }
      }
      // A 4xx other than 408/429 will not get better on retry.
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) break
    } catch (e) {
      const msg = (e as Error).message
      last = { error: msg, latencyMs: Date.now() - started }
      // Never retry SSRF rejections.
      if (/refusing to call/i.test(msg)) break
    }
    if (attempt === tries) break
    // Stay inside the 60 s claim lease: another worker may take the rule over once it lapses.
    const baseWait = status === 429 ? Math.max(2_000, 2_000 * 2 ** (attempt - 1)) : 2_000 * 2 ** (attempt - 1)
    const wait = parseRetryAfterMs(retryAfterHeader, baseWait)
    if (Date.now() - begun + wait + TIMEOUT_MS > BUDGET_MS) break
    await new Promise((r) => setTimeout(r, wait))
  }

  ctx.circuitBreaker?.recordFailure(endpointKey, last.error ?? (last.code ? `HTTP ${last.code}` : "failed"))
  return { ok: false, result: { ...last, attempts: Math.min(attempt, tries) } }
}
