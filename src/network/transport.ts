// Adaptive weighted multi-RPC fetch wrapper with quota header tracking and fast 429 failover.
// Never sleeps on Retry-After (Arkiv returns Retry-After: 3217 on QUOTA_EXCEEDED).
// Browser-safe (zero node:* imports).

import type { WeightedRpcEndpoint } from "./registry"

export type QuotaInfo = {
  endpoint: string
  remaining?: number
  resetAt?: number
  retryAfterSec?: number
  status: number
}

export type RpcMetricInfo = {
  endpoint: string
  status: number | "error"
  latencyMs: number
}

export type ResilientFetchOptions = {
  fetchFn?: typeof fetch
  baseCooldownMs?: number
  maxCooldownMs?: number
  maxRetries?: number
  onQuota?: (info: QuotaInfo) => void
  onRequest?: (info: RpcMetricInfo) => void
  now?: () => number
  random?: () => number
}

type EndpointState = {
  endpoint: WeightedRpcEndpoint
  cooldownUntil: number
  failures: number
}

export function createResilientFetch(endpoints: WeightedRpcEndpoint[], opts: ResilientFetchOptions = {}): typeof fetch {
  if (!endpoints.length) throw new Error("createResilientFetch requires at least one endpoint")
  const fetchFn = opts.fetchFn ?? fetch
  const baseCooldownMs = opts.baseCooldownMs ?? 30_000
  const maxCooldownMs = opts.maxCooldownMs ?? 300_000
  const maxRetries = opts.maxRetries ?? 2
  const now = opts.now ?? Date.now
  const random = opts.random ?? Math.random

  const states: EndpointState[] = endpoints.map((endpoint) => ({ endpoint, cooldownUntil: 0, failures: 0 }))

  function pick(exclude: Set<string>): EndpointState | undefined {
    const t = now()
    const candidates = states.filter((s) => !exclude.has(s.endpoint.url) && s.cooldownUntil <= t)
    const pool = candidates.length ? candidates : states.filter((s) => !exclude.has(s.endpoint.url))
    if (!pool.length) return undefined
    const totalWeight = pool.reduce((sum, s) => sum + Math.max(1, s.endpoint.weight), 0)
    let r = random() * totalWeight
    for (const s of pool) {
      r -= Math.max(1, s.endpoint.weight)
      if (r <= 0) return s
    }
    return pool[pool.length - 1]
  }

  function penalize(s: EndpointState, retryAfterSec?: number): void {
    s.failures++
    const exp = Math.min(maxCooldownMs, baseCooldownMs * 2 ** Math.min(s.failures - 1, 4))
    const raMs = retryAfterSec !== undefined && Number.isFinite(retryAfterSec) ? Math.min(maxCooldownMs, Math.max(baseCooldownMs, retryAfterSec * 1000)) : 0
    s.cooldownUntil = now() + Math.max(exp, raMs)
  }

  function parseQuota(endpoint: string, res: Response): QuotaInfo {
    const remRaw = res.headers.get("x-ratelimit-remaining")
    const rstRaw = res.headers.get("x-ratelimit-reset")
    const raRaw = res.headers.get("retry-after")
    const remaining = remRaw !== null && remRaw !== "" ? Number(remRaw) : undefined
    const resetAt = rstRaw !== null && rstRaw !== "" ? Number(rstRaw) : undefined
    const retryAfterSec = raRaw !== null && raRaw !== "" ? Number(raRaw) : undefined
    return {
      endpoint,
      remaining: remaining !== undefined && Number.isFinite(remaining) ? remaining : undefined,
      resetAt: resetAt !== undefined && Number.isFinite(resetAt) ? resetAt : undefined,
      retryAfterSec: retryAfterSec !== undefined && Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
      status: res.status,
    }
  }

  return (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const tried = new Set<string>()
    let lastError: unknown
    let lastResponse: Response | undefined

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const target = pick(tried)
      if (!target) break
      tried.add(target.endpoint.url)

      const headers = new Headers(init?.headers)
      if (target.endpoint.accessKey && !headers.has("X-API-KEY")) {
        headers.set("X-API-KEY", target.endpoint.accessKey)
      }

      const started = now()
      try {
        const res = await fetchFn(target.endpoint.url, { ...init, headers })
        opts.onRequest?.({ endpoint: target.endpoint.url, status: res.status, latencyMs: now() - started })
        const quota = parseQuota(target.endpoint.url, res)
        if (quota.remaining !== undefined || quota.retryAfterSec !== undefined || res.status === 429) {
          opts.onQuota?.(quota)
        }

        if (res.status === 429) {
          penalize(target, quota.retryAfterSec)
          const hasAlternate = states.some((s) => !tried.has(s.endpoint.url))
          if (hasAlternate && attempt < maxRetries) {
            await res.body?.cancel().catch(() => {})
            lastResponse = res
            continue
          }
          // Return 429 immediately: never sleep on Retry-After!
          return res
        }

        if (res.status === 502 || res.status === 503 || res.status === 504) {
          penalize(target)
          if (attempt < maxRetries) {
            await res.body?.cancel().catch(() => {})
            lastResponse = res
            if (!states.some((s) => !tried.has(s.endpoint.url))) {
              tried.delete(target.endpoint.url)
            }
            continue
          }
          return res
        }

        target.failures = 0
        target.cooldownUntil = 0
        return res
      } catch (e) {
        opts.onRequest?.({ endpoint: target.endpoint.url, status: "error", latencyMs: now() - started })
        penalize(target)
        lastError = e
      }
    }

    if (lastResponse) return lastResponse
    throw lastError ?? new Error("All Arkiv RPC endpoints failed")
  }) as typeof fetch
}
