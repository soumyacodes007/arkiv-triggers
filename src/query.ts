// Paged Arkiv queries with a deadline. A rate-limited client (HTTP 429, e.g. an exhausted anonymous
// budget) does not get an error through the SDK: the transport waits out Retry-After, so a query
// can hang for minutes (arkiv/friction.md #10). Every query here fails after a timeout instead.
//
// Updated for @arkiv-network/sdk@1.0.1: uses `.limit(100).offset(offset).fetch()` pagination
// (max limit is 100, `.atBlock()` and async-iteration were removed), deduplicating by `$key`
// across pages since latest-state queries may shift slightly between requests.

/** How long one query, all its pages together, may take. */
export const QUERY_TIMEOUT_MS = 30_000
/** Arkiv SDK 1.0.1 maximum rows per page. */
export const PAGE_LIMIT = 100

export class QueryTimeoutError extends Error {}

/**
 * One log line for an error. viem's messages span lines (request body first), so a cut-off message hid
 * the part that matters; an exhausted access key showed only "HTTP request failed." (friction #12).
 */
export function describeError(e: unknown, max = 200): string {
  const err = e as { shortMessage?: string; message?: string; status?: number; details?: string }
  const details = String(err?.details ?? "").replace(/^"|"$/g, "")
  if (err?.status === 429 && details === "QUOTA_EXCEEDED") return "Arkiv quota for this access key is used up (429 QUOTA_EXCEEDED); use another ARKIV_ACCESS_KEY"
  if (err?.status === 429 && /ANON_COST_LIMITED/.test(details)) return "Arkiv's anonymous query budget is used up (429); set ARKIV_ACCESS_KEY"
  const head = (err?.shortMessage ?? err?.message ?? String(e)).split("\n")[0]
  return [head, err?.status && `status ${err.status}`, details].filter(Boolean).join(" · ").slice(0, max)
}

/**
 * A fetch for Arkiv RPC that retries gateway errors (502/503/504) twice and never a 429. viem's own
 * retry honours Retry-After, and an exhausted Arkiv budget sends Retry-After: 3217 (about 54 minutes),
 * so one request could stall a worker for close to an hour (friction #10).
 */
export const patientFetch: typeof fetch = async (input, init) => {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(input, init)
    if (attempt < 2 && (res.status === 502 || res.status === 503 || res.status === 504)) {
      await res.body?.cancel()
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
      continue
    }
    return res
  }
}

/** viem http() options for Arkiv: 30 s per request, gateway errors retried, 429 never waited out. */
export function rpcOptions(headers?: Record<string, string>) {
  return { retryCount: 0, timeout: 30_000, fetchFn: patientFetch, ...(headers ? { fetchOptions: { headers } } : {}) }
}

/** Pages through an Arkiv query, failing after `timeoutMs` rather than hanging (friction #10). */
export async function pageAll<T>(
  reader: any,
  build: (c: any) => any,
  map: (e: any) => T | undefined,
  opts: { at?: bigint; timeoutMs?: number } = {},
): Promise<T[]> {
  const ms = opts.timeoutMs ?? QUERY_TIMEOUT_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new QueryTimeoutError(
            `an Arkiv query took over ${ms / 1000} s; the node may be rate-limiting this client. Use an access key (ARKIV_ACCESS_KEY, or accessKey in code)`,
          ),
        ),
      ms,
    )
  })

  const run = async () => {
    const sample = build(reader).limit(PAGE_LIMIT)

    // SDK 1.0.1 path: `.limit(100).offset(offset).fetch()` -> { entities, skipped, blockNumber }
    if (typeof sample.fetch === "function") {
      const out: T[] = []
      const seen = new Set<string>()
      let offset = 0
      for (;;) {
        const page = await build(reader).limit(PAGE_LIMIT).offset(offset).fetch()
        const entities = page.entities ?? []
        for (const e of entities) {
          const k = String(e.$key ?? e.key ?? "").toLowerCase()
          if (k) {
            if (seen.has(k)) continue
            seen.add(k)
          }
          const v = map(e)
          if (v !== undefined) out.push(v)
        }
        const covered = entities.length + Number(page.skipped ?? 0)
        if (covered < PAGE_LIMIT) break
        offset += covered
      }
      return out
    }

    // Fallback for mocked legacy async-iterator builders in unit tests.
    const iter =
      typeof sample.atBlock === "function"
        ? sample.atBlock(opts.at ?? (await reader.getBlockNumber()))
        : sample
    const out: T[] = []
    for await (const e of iter) {
      const v = map(e)
      if (v !== undefined) out.push(v)
    }
    return out
  }

  try {
    return await Promise.race([run(), timeout])
  } finally {
    clearTimeout(timer)
  }
}
