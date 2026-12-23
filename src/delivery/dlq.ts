// Durable Delivery Queue, Dead-Letter Queue (DLQ), and [since, until] bulk replay (Svix pattern).
// Features:
//   - 7-step long-tail retry schedule ([5s, 60s, 300s, 1800s, 7200s, 21600s, 43200s])
//   - ±20% jitter, 60s minimum overload penalty on 429/timeout, Retry-After clamped to [base, base*2]
//   - Bulk replay capped at 14 days / 10,000 items, excluding any eventId that already succeeded
//   - Manual replays tagged `triggerType: "manual"` so they never trigger recursive retry storms

import type { SqlExecutor } from "../coord/cloud"

export const DEFAULT_RETRY_SCHEDULE_SEC = [5, 60, 300, 1800, 7200, 21600, 43200] as const
export const MAX_REPLAY_WINDOW_MS = 14 * 86_400_000
export const MAX_REPLAY_ITEMS = 10_000
const OVERLOAD_PENALTY_MS = 60_000
const JITTER_DELTA = 0.2

export type DeliveryStatus = "pending" | "succeeded" | "dlq"
export type DeliveryTriggerType = "auto" | "manual"

export const DELIVERY_DLQ_SQL = `
CREATE TABLE IF NOT EXISTS deliveries (
  delivery_id         TEXT PRIMARY KEY,
  event_id            TEXT NOT NULL,
  tenant_id           TEXT NOT NULL,
  workflow_key        TEXT NOT NULL,
  destination_url     TEXT NOT NULL,
  body                TEXT NOT NULL,
  headers_json        TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'dlq')),
  trigger_type        TEXT NOT NULL CHECK (trigger_type IN ('auto', 'manual')),
  attempt_count       INTEGER NOT NULL DEFAULT 0,
  next_attempt_at_ms  BIGINT NOT NULL,
  last_status_code    INTEGER,
  last_error          TEXT,
  created_at_ms       BIGINT NOT NULL,
  updated_at_ms       BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries (status, next_attempt_at_ms);
CREATE INDEX IF NOT EXISTS idx_deliveries_tenant ON deliveries (tenant_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_deliveries_event ON deliveries (event_id, status);
`

export type DeliveryRecord = {
  deliveryId: string
  eventId: string
  tenantId: string
  workflowKey: string
  destinationUrl: string
  body: string
  headers: Record<string, string>
  status: DeliveryStatus
  triggerType: DeliveryTriggerType
  attemptCount: number
  nextAttemptAtMs: number
  lastStatusCode?: number
  lastError?: string
  createdAtMs: number
  updatedAtMs: number
}

export type EnqueueDeliveryInput = {
  eventId: string
  tenantId: string
  workflowKey: string
  destinationUrl: string
  body: string
  headers: Record<string, string>
  triggerType?: DeliveryTriggerType
  nextAttemptAtMs?: number
}

export type DeliveryAttemptOutcome = {
  ok: boolean
  statusCode?: number
  retryAfterHeader?: string | null
  error?: string
  timedOut?: boolean
}

export type ReplayFilter = {
  tenantId?: string
  workflowKey?: string
  sinceMs: number
  untilMs: number
  maxItems?: number
}

export interface DeliveryStore {
  insert(rec: DeliveryRecord): Promise<void>
  update(rec: DeliveryRecord): Promise<void>
  listDue(nowMs: number, limit: number): Promise<DeliveryRecord[]>
  listFailedInWindow(filter: ReplayFilter): Promise<DeliveryRecord[]>
  succeededEventIds(eventIds: readonly string[]): Promise<Set<string>>
  countByStatus(tenantId?: string): Promise<{ pending: number; succeeded: number; dlq: number }>
}

let dSeq = 0
const newDeliveryId = () => `dlv-${Date.now()}-${++dSeq}`

export class MemoryDeliveryStore implements DeliveryStore {
  readonly #items = new Map<string, DeliveryRecord>()

  async insert(rec: DeliveryRecord): Promise<void> {
    this.#items.set(rec.deliveryId, { ...rec, headers: { ...rec.headers } })
  }

  async update(rec: DeliveryRecord): Promise<void> {
    this.#items.set(rec.deliveryId, { ...rec, headers: { ...rec.headers } })
  }

  async listDue(nowMs: number, limit: number): Promise<DeliveryRecord[]> {
    return [...this.#items.values()]
      .filter((r) => r.status === "pending" && r.nextAttemptAtMs <= nowMs)
      .sort((a, b) => a.nextAttemptAtMs - b.nextAttemptAtMs)
      .slice(0, limit)
      .map((r) => ({ ...r, headers: { ...r.headers } }))
  }

  async listFailedInWindow(filter: ReplayFilter): Promise<DeliveryRecord[]> {
    const cap = Math.min(filter.maxItems ?? MAX_REPLAY_ITEMS, MAX_REPLAY_ITEMS)
    return [...this.#items.values()]
      .filter((r) => {
        if (r.status !== "dlq") return false
        if (r.createdAtMs < filter.sinceMs || r.createdAtMs > filter.untilMs) return false
        if (filter.tenantId && r.tenantId !== filter.tenantId) return false
        if (filter.workflowKey && r.workflowKey.toLowerCase() !== filter.workflowKey.toLowerCase()) return false
        return true
      })
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .slice(0, cap)
      .map((r) => ({ ...r, headers: { ...r.headers } }))
  }

  async succeededEventIds(eventIds: readonly string[]): Promise<Set<string>> {
    const wanted = new Set(eventIds)
    const out = new Set<string>()
    for (const r of this.#items.values()) {
      if (r.status === "succeeded" && wanted.has(r.eventId)) out.add(r.eventId)
    }
    return out
  }

  async countByStatus(tenantId?: string): Promise<{ pending: number; succeeded: number; dlq: number }> {
    const out = { pending: 0, succeeded: 0, dlq: 0 }
    for (const r of this.#items.values()) {
      if (tenantId && r.tenantId !== tenantId) continue
      out[r.status]++
    }
    return out
  }
}

export class PostgresDeliveryStore implements DeliveryStore {
  constructor(private readonly sql: SqlExecutor) {}

  async ensureSchema(): Promise<void> {
    await this.sql.query(DELIVERY_DLQ_SQL)
  }

  #row(r: any): DeliveryRecord {
    return {
      deliveryId: r.delivery_id,
      eventId: r.event_id,
      tenantId: r.tenant_id,
      workflowKey: r.workflow_key,
      destinationUrl: r.destination_url,
      body: r.body,
      headers: JSON.parse(r.headers_json || "{}"),
      status: r.status,
      triggerType: r.trigger_type,
      attemptCount: Number(r.attempt_count),
      nextAttemptAtMs: Number(r.next_attempt_at_ms),
      lastStatusCode: r.last_status_code != null ? Number(r.last_status_code) : undefined,
      lastError: r.last_error ?? undefined,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }
  }

  async insert(rec: DeliveryRecord): Promise<void> {
    await this.sql.query(
      `INSERT INTO deliveries (delivery_id, event_id, tenant_id, workflow_key, destination_url, body, headers_json, status, trigger_type, attempt_count, next_attempt_at_ms, last_status_code, last_error, created_at_ms, updated_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        rec.deliveryId,
        rec.eventId,
        rec.tenantId,
        rec.workflowKey,
        rec.destinationUrl,
        rec.body,
        JSON.stringify(rec.headers),
        rec.status,
        rec.triggerType,
        rec.attemptCount,
        rec.nextAttemptAtMs,
        rec.lastStatusCode ?? null,
        rec.lastError ?? null,
        rec.createdAtMs,
        rec.updatedAtMs,
      ],
    )
  }

  async update(rec: DeliveryRecord): Promise<void> {
    await this.sql.query(
      `UPDATE deliveries
       SET status = $2, attempt_count = $3, next_attempt_at_ms = $4, last_status_code = $5, last_error = $6, updated_at_ms = $7
       WHERE delivery_id = $1`,
      [rec.deliveryId, rec.status, rec.attemptCount, rec.nextAttemptAtMs, rec.lastStatusCode ?? null, rec.lastError ?? null, rec.updatedAtMs],
    )
  }

  async listDue(nowMs: number, limit: number): Promise<DeliveryRecord[]> {
    const res = await this.sql.query(
      `SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at_ms <= $1 ORDER BY next_attempt_at_ms ASC LIMIT $2`,
      [nowMs, limit],
    )
    return res.rows.map((r) => this.#row(r))
  }

  async listFailedInWindow(filter: ReplayFilter): Promise<DeliveryRecord[]> {
    const cap = Math.min(filter.maxItems ?? MAX_REPLAY_ITEMS, MAX_REPLAY_ITEMS)
    const conds = [`status = 'dlq'`, `created_at_ms >= $1`, `created_at_ms <= $2`]
    const params: unknown[] = [filter.sinceMs, filter.untilMs]
    if (filter.tenantId) {
      params.push(filter.tenantId)
      conds.push(`tenant_id = $${params.length}`)
    }
    if (filter.workflowKey) {
      params.push(filter.workflowKey.toLowerCase())
      conds.push(`LOWER(workflow_key) = $${params.length}`)
    }
    params.push(cap)
    const res = await this.sql.query(
      `SELECT * FROM deliveries WHERE ${conds.join(" AND ")} ORDER BY created_at_ms ASC LIMIT $${params.length}`,
      params,
    )
    return res.rows.map((r) => this.#row(r))
  }

  async succeededEventIds(eventIds: readonly string[]): Promise<Set<string>> {
    if (!eventIds.length) return new Set()
    const marks = eventIds.map((_, i) => `$${i + 1}`).join(", ")
    const res = await this.sql.query<{ event_id: string }>(
      `SELECT DISTINCT event_id FROM deliveries WHERE status = 'succeeded' AND event_id IN (${marks})`,
      eventIds,
    )
    return new Set(res.rows.map((r) => r.event_id))
  }

  async countByStatus(tenantId?: string): Promise<{ pending: number; succeeded: number; dlq: number }> {
    const sql = tenantId
      ? `SELECT status, COUNT(*) AS cnt FROM deliveries WHERE tenant_id = $1 GROUP BY status`
      : `SELECT status, COUNT(*) AS cnt FROM deliveries GROUP BY status`
    const res = await this.sql.query<{ status: DeliveryStatus; cnt: string | number }>(sql, tenantId ? [tenantId] : [])
    const out = { pending: 0, succeeded: 0, dlq: 0 }
    for (const r of res.rows) out[r.status] = Number(r.cnt)
    return out
  }
}

export class DeliveryQueue {
  readonly #scheduleSec: readonly number[]
  readonly #now: () => number
  readonly #random: () => number

  constructor(
    private readonly store: DeliveryStore,
    opts: { scheduleSec?: readonly number[]; now?: () => number; random?: () => number } = {},
  ) {
    this.#scheduleSec = opts.scheduleSec ?? DEFAULT_RETRY_SCHEDULE_SEC
    this.#now = opts.now ?? Date.now
    this.#random = opts.random ?? Math.random
  }

  /** Computes the next backoff delay with ±20% jitter, 60s overload penalty, and clamped Retry-After. */
  nextBackoffMs(attemptIndex: number, opts: { statusCode?: number; retryAfterHeader?: string | null; timedOut?: boolean } = {}): number {
    const idx = Math.min(Math.max(0, attemptIndex), this.#scheduleSec.length - 1)
    let baseMs = this.#scheduleSec[idx] * 1000
    if (opts.statusCode === 429 || opts.timedOut) {
      baseMs = Math.max(baseMs, OVERLOAD_PENALTY_MS)
    }
    if (opts.retryAfterHeader) {
      const secs = Number(opts.retryAfterHeader.trim())
      if (Number.isFinite(secs) && secs > 0) {
        return Math.min(baseMs * 2, Math.max(baseMs, secs * 1000))
      }
    }
    const factor = 1 + (this.#random() * 2 - 1) * JITTER_DELTA
    return Math.max(100, Math.round(baseMs * factor))
  }

  async enqueue(input: EnqueueDeliveryInput): Promise<DeliveryRecord> {
    const now = this.#now()
    const rec: DeliveryRecord = {
      deliveryId: newDeliveryId(),
      eventId: input.eventId,
      tenantId: input.tenantId,
      workflowKey: input.workflowKey,
      destinationUrl: input.destinationUrl,
      body: input.body,
      headers: { ...input.headers },
      status: "pending",
      triggerType: input.triggerType ?? "auto",
      attemptCount: 0,
      nextAttemptAtMs: input.nextAttemptAtMs ?? now,
      createdAtMs: now,
      updatedAtMs: now,
    }
    await this.store.insert(rec)
    return rec
  }

  async processDue(
    deliverFn: (rec: DeliveryRecord) => Promise<DeliveryAttemptOutcome>,
    limit = 50,
  ): Promise<{ processed: number; succeeded: number; retried: number; deadLettered: number }> {
    const now = this.#now()
    const due = await this.store.listDue(now, limit)
    let succeeded = 0
    let retried = 0
    let deadLettered = 0

    for (const rec of due) {
      const outcome = await deliverFn(rec).catch(
        (e): DeliveryAttemptOutcome => ({ ok: false, error: (e as Error).message }),
      )
      rec.attemptCount++
      rec.lastStatusCode = outcome.statusCode
      rec.lastError = outcome.error?.slice(0, 200)
      rec.updatedAtMs = this.#now()

      if (outcome.ok) {
        rec.status = "succeeded"
        succeeded++
      } else {
        const nonRetryable4xx =
          outcome.statusCode !== undefined &&
          outcome.statusCode >= 400 &&
          outcome.statusCode < 500 &&
          outcome.statusCode !== 408 &&
          outcome.statusCode !== 429
        const exhausted = rec.attemptCount >= this.#scheduleSec.length
        // Manual replays never start recursive automatic retry storms.
        if (rec.triggerType === "manual" || nonRetryable4xx || exhausted) {
          rec.status = "dlq"
          deadLettered++
        } else {
          rec.status = "pending"
          rec.nextAttemptAtMs =
            rec.updatedAtMs +
            this.nextBackoffMs(rec.attemptCount - 1, {
              statusCode: outcome.statusCode,
              retryAfterHeader: outcome.retryAfterHeader,
              timedOut: outcome.timedOut,
            })
          retried++
        }
      }
      await this.store.update(rec)
    }

    return { processed: due.length, succeeded, retried, deadLettered }
  }

  /**
   * Replays failed DLQ deliveries in `[sinceMs, untilMs]` (capped at 14 days / 10,000 items),
   * excluding any `eventId` that already succeeded, tagged `triggerType: "manual"`.
   */
  async replayWindow(filter: ReplayFilter): Promise<{ queued: number; skippedSucceeded: number; deliveryIds: string[] }> {
    if (filter.untilMs < filter.sinceMs) throw new RangeError("untilMs must be >= sinceMs")
    if (filter.untilMs - filter.sinceMs > MAX_REPLAY_WINDOW_MS) {
      throw new RangeError(`replay window cannot exceed 14 days (${MAX_REPLAY_WINDOW_MS} ms)`)
    }
    const candidates = await this.store.listFailedInWindow(filter)
    const succeeded = await this.store.succeededEventIds(candidates.map((c) => c.eventId))

    const deliveryIds: string[] = []
    let skippedSucceeded = 0
    const seenEvents = new Set<string>()

    for (const c of candidates) {
      if (succeeded.has(c.eventId) || seenEvents.has(c.eventId)) {
        skippedSucceeded++
        continue
      }
      seenEvents.add(c.eventId)
      const replayed = await this.enqueue({
        eventId: c.eventId,
        tenantId: c.tenantId,
        workflowKey: c.workflowKey,
        destinationUrl: c.destinationUrl,
        body: c.body,
        headers: c.headers,
        triggerType: "manual",
      })
      deliveryIds.push(replayed.deliveryId)
    }

    return { queued: deliveryIds.length, skippedSucceeded, deliveryIds }
  }

  counts = (tenantId?: string) => this.store.countByStatus(tenantId)
}
