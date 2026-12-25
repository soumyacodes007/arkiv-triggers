// The Telegram action, and the "tap Start, get your chat code" linking bot.
// The bot token lives only in the worker's environment. A rule carries the chat ID sealed to this
// worker (`sealed:v2:` with AAD or legacy `sealed:v1:`), so only this worker can read where to send.

import { fillMessage } from "../schema"
import { openSealedAny, sealKeyProviderFromWorkerKey } from "../seal"
import type { ActionRunner } from "./types"

const API = "https://api.telegram.org"
const TIMEOUT_MS = 10_000
/** All attempts of one firing together, well inside the claim lease (as for webhooks). */
const BUDGET_MS = 30_000

/**
 * Proactive Telegram Bot API rate limiter:
 * - Enforces <= `globalPerSec` messages/sec globally (default 28, below Telegram's 30/s cap)
 * - Enforces <= 1 message per `perChatMinMs` per chat ID (default 1,000 ms)
 */
export class TelegramRateLimiter {
  readonly #globalIntervalMs: number
  readonly #perChatMinMs: number
  readonly #now: () => number
  readonly #sleep: (ms: number) => Promise<void>
  #nextGlobalAt = 0
  #nextChatAt = new Map<string, number>()

  constructor(opts: {
    globalPerSec?: number
    perChatMinMs?: number
    now?: () => number
    sleep?: (ms: number) => Promise<void>
  } = {}) {
    const rate = Math.max(1, opts.globalPerSec ?? 28)
    this.#globalIntervalMs = Math.ceil(1000 / rate)
    this.#perChatMinMs = Math.max(0, opts.perChatMinMs ?? 1_000)
    this.#now = opts.now ?? Date.now
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  /** Reserves the next legal send slot for `chatId` and waits if needed. Returns waited milliseconds. */
  async acquire(chatId: string): Promise<number> {
    const now = this.#now()
    const key = String(chatId)
    const chatReadyAt = this.#nextChatAt.get(key) ?? now
    const sendAt = Math.max(now, this.#nextGlobalAt, chatReadyAt)
    const waitMs = Math.max(0, sendAt - now)

    this.#nextGlobalAt = sendAt + this.#globalIntervalMs
    this.#nextChatAt.set(key, sendAt + this.#perChatMinMs)
    if (this.#nextChatAt.size > 10_000) {
      const oldest = this.#nextChatAt.keys().next().value
      if (oldest !== undefined) this.#nextChatAt.delete(oldest)
    }

    if (waitMs > 0) await this.#sleep(waitMs)
    return waitMs
  }
}

const defaultLimiter = new TelegramRateLimiter()

async function call(fetchFn: typeof fetch, token: string, method: string, body: unknown, timeoutMs = TIMEOUT_MS) {
  const res = await fetchFn(`${API}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean
    result?: any
    description?: string
    parameters?: { retry_after?: number }
  }
  return { status: res.status, json }
}

export const runTelegram: ActionRunner = async (ctx) => {
  const { rule } = ctx
  if (!ctx.telegramToken) return { ok: false, result: { error: "this worker has no Telegram bot token" } }
  if (!rule.chat || !rule.message) return { ok: false, result: { error: "the rule has no sealed chat or message" } }
  let chatId: string
  try {
    const provider =
      ctx.sealKeyProvider ??
      (ctx.workerKey ? sealKeyProviderFromWorkerKey(ctx.workerKey) : undefined)
    if (!provider) throw new Error("sealKeyProvider or workerKey is required to open sealed chat")
    chatId = openSealedAny(rule.chat, provider, {
      creator: rule.creator,
      worker: ctx.account.address,
      field: "chat",
      app: rule.app,
    })
  } catch (e) {
    return { ok: false, result: { error: `cannot open the chat: ${(e as Error).message}` } }
  }
  const text = fillMessage(rule.message, {
    entity: rule.trigger.on === "expire" ? rule.trigger.target : "-",
    time: ctx.timeText,
    rule: rule.name ?? rule.key,
  })
  const tries = Math.max(1, (rule.retries ?? 3) + 1)
  const begun = Date.now()
  let last: { code?: number; error?: string; latencyMs?: number } = {}
  let attempt = 1
  for (; attempt <= tries; attempt++) {
    const started = Date.now()
    let retryAfterMs: number | undefined
    try {
      await (ctx.telegramRateLimiter ?? defaultLimiter).acquire(chatId)
      const { status, json } = await call(ctx.fetch, ctx.telegramToken, "sendMessage", { chat_id: chatId, text })
      last = { code: status, latencyMs: Date.now() - started }
      if (json.ok) return { ok: true, result: { ...last, messageId: json.result?.message_id, attempts: attempt } }
      last.error = json.description
      if (json.parameters?.retry_after) retryAfterMs = json.parameters.retry_after * 1000
      if (status >= 400 && status < 500 && status !== 429) break
    } catch (e) {
      last = { error: (e as Error).message, latencyMs: Date.now() - started }
    }
    if (attempt === tries) break
    const baseWait = 2_000 * 2 ** (attempt - 1)
    const wait = retryAfterMs !== undefined ? Math.min(baseWait * 2, Math.max(baseWait, retryAfterMs)) : baseWait
    if (Date.now() - begun + wait + TIMEOUT_MS > BUDGET_MS) break
    await new Promise((r) => setTimeout(r, wait))
  }
  return { ok: false, result: { ...last, attempts: Math.min(attempt, tries) } }
}

/**
 * Answers "/start" with the chat's code, so a user can paste it into the dashboard, which seals it
 * to this worker. Long-polls getUpdates; returns a function that stops it.
 * Note: for HA multi-replica deployments, disable polling (TELEGRAM_INGRESS=disabled) and handle
 * linking via a stateless Telegram webhook endpoint to avoid 409 Conflict errors.
 */
export function startTelegramLinking(token: string, opts: { fetch?: typeof fetch; log?: (s: string) => void } = {}): () => void {
  const fetchFn = opts.fetch ?? fetch
  let stopped = false
  let offset = 0
  void (async () => {
    while (!stopped) {
      try {
        // Telegram may hold an idle poll for 25 s; leave time for its response to arrive.
        const { json } = await call(fetchFn, token, "getUpdates", { offset, timeout: 25, allowed_updates: ["message"] }, 35_000)
        for (const u of json.result ?? []) {
          offset = u.update_id + 1
          const msg = u.message
          if (msg?.text?.trim().startsWith("/start")) {
            await call(fetchFn, token, "sendMessage", {
              chat_id: msg.chat.id,
              text: `Your OpenTrigger chat code is ${msg.chat.id}\n\nPaste it into the dashboard. It is sealed so only the OpenTrigger worker can read it; it never goes on Arkiv in plain text.`,
            })
            opts.log?.("answered a /start with a chat code")
          }
        }
      } catch (e) {
        opts.log?.(`telegram linking: ${(e as Error).message}`)
        await new Promise((r) => setTimeout(r, 5_000))
      }
    }
  })()
  return () => {
    stopped = true
  }
}
