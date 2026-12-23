// Stateless Telegram webhook ingress (`POST /telegram/webhook`) — Node-only.
// Replaces in-worker `getUpdates` long-polling for HA multi-replica deployments (fixes 409 Conflict).

import { createHash, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

const API = "https://api.telegram.org"
const MAX_UPDATE_BYTES = 65_536

function digest(s: string): Buffer {
  return createHash("sha256").update(s, "utf8").digest()
}

/** Constant-time comparison of `X-Telegram-Bot-Api-Secret-Token`. */
export function verifyTelegramSecret(received: string | string[] | undefined, expected: string): boolean {
  if (!expected) return false
  const val = Array.isArray(received) ? received[0] : received
  if (!val) return false
  return timingSafeEqual(digest(val), digest(expected))
}

export type TelegramWebhookResult = {
  status: 200 | 400 | 401
  ok: boolean
  handled?: boolean
  chatId?: string
  error?: string
}

export async function handleTelegramWebhook(opts: {
  secretToken: string
  botToken: string
  headers: Record<string, string | string[] | undefined>
  body: string
  fetchFn?: typeof fetch
  log?: (msg: string) => void
}): Promise<TelegramWebhookResult> {
  const headerVal =
    opts.headers["x-telegram-bot-api-secret-token"] ??
    opts.headers["X-Telegram-Bot-Api-Secret-Token"]
  if (!verifyTelegramSecret(headerVal, opts.secretToken)) {
    return { status: 401, ok: false, error: "invalid Telegram webhook secret token" }
  }

  let update: { message?: { text?: string; chat?: { id?: number | string } } }
  try {
    update = JSON.parse(opts.body)
  } catch {
    return { status: 400, ok: false, error: "invalid JSON body" }
  }

  const msg = update?.message
  const text = msg?.text?.trim() ?? ""
  const chatId = msg?.chat?.id
  if (!text.startsWith("/start") || chatId === undefined) {
    return { status: 200, ok: true, handled: false }
  }

  const fetchFn = opts.fetchFn ?? fetch
  const res = await fetchFn(`${API}/bot${opts.botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: `Your OpenTrigger chat code is ${chatId}\n\nPaste it into Connections in the dashboard. It is sealed (` + "`sealed:v2:`" + `) so only your worker can read it; it never goes on Arkiv in plain text.`,
    }),
    signal: AbortSignal.timeout(10_000),
  })
  await res.body?.cancel().catch(() => {})
  opts.log?.("answered a stateless /start webhook with a chat code")
  return { status: 200, ok: true, handled: true, chatId: String(chatId) }
}

/** Creates a ready-to-mount Node `http` request handler for `POST /telegram/webhook`. */
export function createTelegramHttpHandler(opts: {
  secretToken: string
  botToken: string
  fetchFn?: typeof fetch
  log?: (msg: string) => void
}): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "method not allowed" }))
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    let tooBig = false
    req.on("data", (chunk: Buffer) => {
      if (tooBig) return
      bytes += chunk.byteLength
      if (bytes > MAX_UPDATE_BYTES) {
        tooBig = true
        res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "payload too large" }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (tooBig) return
      const body = Buffer.concat(chunks).toString("utf8")
      void handleTelegramWebhook({
        secretToken: opts.secretToken,
        botToken: opts.botToken,
        headers: req.headers,
        body,
        fetchFn: opts.fetchFn,
        log: opts.log,
      })
        .then((out) => {
          res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out))
        })
        .catch((e) => {
          opts.log?.(`telegram webhook error: ${(e as Error).message}`)
          res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "internal error" }))
        })
    })
  }
}
