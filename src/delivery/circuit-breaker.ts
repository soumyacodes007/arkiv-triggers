// Per-endpoint circuit breaker (CLOSED -> OPEN -> HALF_OPEN), persisted via StorageAdapter.
// Inspired by Svix's automatic endpoint failure disabling.

import type { EndpointHealth, StorageAdapter } from "../storage/store"

export type CircuitBreakerOptions = {
  /** Consecutive failures before considering opening. Default: 5. */
  failureThreshold?: number
  /** Continuous failure window before opening (ms). Default: 1 hour. */
  disableAfterMs?: number
  /** Cooldown before allowing a single half-open probe (ms). Default: 15 minutes. */
  halfOpenCooldownMs?: number
  now?: () => number
  onStateChange?: (key: string, from: EndpointHealth["state"], to: EndpointHealth["state"], health: EndpointHealth) => void
}

export class EndpointCircuitBreaker {
  readonly #threshold: number
  readonly #disableAfterMs: number
  readonly #halfOpenMs: number
  readonly #now: () => number

  constructor(
    private readonly storage: StorageAdapter,
    private readonly opts: CircuitBreakerOptions = {},
  ) {
    this.#threshold = opts.failureThreshold ?? 5
    this.#disableAfterMs = opts.disableAfterMs ?? 60 * 60_000
    this.#halfOpenMs = opts.halfOpenCooldownMs ?? 15 * 60_000
    this.#now = opts.now ?? Date.now
  }

  stateOf(key: string): EndpointHealth["state"] {
    return this.storage.getEndpointHealth(key)?.state ?? "closed"
  }

  canAttempt(key: string): boolean {
    const h = this.storage.getEndpointHealth(key)
    if (!h || h.state === "closed") return true
    if (h.state === "half_open") return true
    const t = this.#now()
    if (h.openedAt !== undefined && t - h.openedAt >= this.#halfOpenMs) {
      const next: EndpointHealth = { ...h, state: "half_open" }
      this.storage.setEndpointHealth(key, next)
      this.opts.onStateChange?.(key, "open", "half_open", next)
      return true
    }
    return false
  }

  recordSuccess(key: string): void {
    const prev = this.storage.getEndpointHealth(key)
    const next: EndpointHealth = {
      key,
      state: "closed",
      consecutiveFailures: 0,
      firstFailureAt: undefined,
      openedAt: undefined,
      lastSuccessAt: this.#now(),
      lastError: undefined,
    }
    this.storage.setEndpointHealth(key, next)
    if (prev && prev.state !== "closed") {
      this.opts.onStateChange?.(key, prev.state, "closed", next)
    }
  }

  recordFailure(key: string, error?: string): EndpointHealth {
    const t = this.#now()
    const prev = this.storage.getEndpointHealth(key) ?? {
      key,
      state: "closed" as const,
      consecutiveFailures: 0,
    }
    const consecutiveFailures = prev.consecutiveFailures + 1
    const firstFailureAt = prev.firstFailureAt ?? t
    const elapsed = t - firstFailureAt
    const shouldOpen =
      prev.state === "half_open" ||
      (consecutiveFailures >= this.#threshold && (elapsed >= this.#disableAfterMs || consecutiveFailures >= this.#threshold * 3))

    const nextState: EndpointHealth["state"] = shouldOpen ? "open" : prev.state
    const next: EndpointHealth = {
      key,
      state: nextState,
      consecutiveFailures,
      firstFailureAt,
      openedAt: nextState === "open" ? (prev.state === "open" ? prev.openedAt ?? t : t) : prev.openedAt,
      lastSuccessAt: prev.lastSuccessAt,
      lastError: error?.slice(0, 200),
    }
    this.storage.setEndpointHealth(key, next)
    if (prev.state !== nextState) {
      this.opts.onStateChange?.(key, prev.state, nextState, next)
    }
    return next
  }
}
