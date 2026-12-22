// Structured logger with automatic secret redaction (zero dependencies).

export type LogLevel = "debug" | "info" | "warn" | "error"
export type LogFormat = "json" | "pretty"

export type Logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => void
  info: (msg: string, fields?: Record<string, unknown>) => void
  warn: (msg: string, fields?: Record<string, unknown>) => void
  error: (msg: string, fields?: Record<string, unknown>) => void
  /** Backwards-compatible single-string log sink. */
  line: (msg: string) => void
}

const HEX_PRIVATE_KEY_RE = /\b0x[0-9a-fA-F]{64}\b/g
const TG_BOT_URL_RE = /\/bot\d+:[A-Za-z0-9_-]{20,}\//g
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi

/** Scrubs Telegram bot tokens, Bearer headers, and configured secret substrings from log output. */
export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let out = input.replace(TG_BOT_URL_RE, "/bot[REDACTED]/").replace(BEARER_RE, "Bearer [REDACTED]")
  for (const s of extraSecrets) {
    if (s && s.length >= 6) out = out.split(s).join("[REDACTED]")
  }
  return out
}

/** Optional stricter scrubber when logging config/env errors that could echo private keys. */
export function redactKeysAndSecrets(input: string, extraSecrets: readonly string[] = []): string {
  return redactSecrets(input, extraSecrets).replace(HEX_PRIVATE_KEY_RE, "0x[REDACTED_HEX64]")
}

export function createLogger(opts: {
  format?: LogFormat
  secrets?: readonly string[]
  sink?: (line: string) => void
  prefix?: string
} = {}): Logger {
  const format = opts.format ?? "pretty"
  const secrets = opts.secrets ?? []
  const prefix = opts.prefix ?? "[OpenTrigger]"
  const sink = opts.sink ?? ((line: string) => console.log(line))

  function emit(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    const cleanMsg = redactSecrets(msg, secrets)
    if (format === "json") {
      const payload: Record<string, unknown> = {
        ts: new Date().toISOString(),
        level,
        msg: cleanMsg,
      }
      if (fields) {
        for (const [k, v] of Object.entries(fields)) {
          if (typeof v === "bigint") payload[k] = v.toString()
          else if (typeof v === "string") payload[k] = redactSecrets(v, secrets)
          else payload[k] = v
        }
      }
      sink(JSON.stringify(payload))
    } else {
      const suffix = fields
        ? " " +
          Object.entries(fields)
            .map(([k, v]) => `${k}=${typeof v === "bigint" ? v.toString() : redactSecrets(String(v), secrets)}`)
            .join(" ")
        : ""
      sink(`${prefix} ${level === "info" ? "" : level.toUpperCase() + " "}${cleanMsg}${suffix}`)
    }
  }

  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    line: (m) => emit("info", m),
  }
}
