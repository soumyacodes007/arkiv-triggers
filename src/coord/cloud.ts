// CloudCoordinator: zero-on-chain-gas HA lease coordination for multi-replica OpenTrigger Cloud
// clusters using PostgreSQL atomic conditional upserts OR Redis Redlock-style SET NX PX + Lua scripts.
// Strictly monotonic fencing tokens prevent stale replicas from clobbering a successor's lease.

import type { Hex } from "viem"
import type { Coordinator, Lease, TriggerCandidate } from "./interface"

export type SqlQueryResult<T = Record<string, unknown>> = { rows: T[] }

/** Driver-agnostic SQL executor (compatible with `pg`, `postgres`, Neon, Supabase, or test fakes). */
export interface SqlExecutor {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<SqlQueryResult<T>>
}

/** Driver-agnostic Redis lock client (compatible with `ioredis` or `node-redis` adapters). */
export interface RedisLockClient {
  set(key: string, value: string, mode: "PX", ttlMs: number, cond: "NX"): Promise<"OK" | null>
  incr(key: string): Promise<number>
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>
}

export const CLOUD_COORDINATOR_SQL = `
CREATE TABLE IF NOT EXISTS cloud_leases (
  lease_key      TEXT PRIMARY KEY,
  worker_id      TEXT NOT NULL,
  run_id         TEXT NOT NULL,
  epoch          NUMERIC(78, 0) NOT NULL,
  fencing_token  BIGINT NOT NULL,
  expires_at_ms  BIGINT NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cloud_leases_exp ON cloud_leases (expires_at_ms);
`

const leaseKeyOf = (key: Hex, epoch: bigint) => `${key.toLowerCase()}:${epoch.toString()}`
const runIdOf = (key: Hex, epoch: bigint) => `run-${key.slice(2, 10).toLowerCase()}-${epoch.toString()}`

/**
 * PostgreSQL HA lease coordinator.
 * Uses an atomic `INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at_ms <= $now` so two replicas
 * racing for the same candidate yield exactly ONE winner, with a strictly monotonic fencing token.
 */
export class PostgresCloudCoordinator implements Coordinator {
  readonly #leaseMs: number
  readonly #now: () => number

  constructor(
    private readonly sql: SqlExecutor,
    private readonly workerId: string,
    opts: { leaseMs?: number; now?: () => number } = {},
  ) {
    this.#leaseMs = opts.leaseMs ?? 45_000
    this.#now = opts.now ?? Date.now
  }

  async ensureSchema(): Promise<void> {
    await this.sql.query(CLOUD_COORDINATOR_SQL)
  }

  async acquire(candidates: readonly TriggerCandidate[], _head: bigint): Promise<Lease[]> {
    const out: Lease[] = []
    const now = this.#now()
    const expiresAt = now + this.#leaseMs

    for (const c of candidates) {
      const lk = leaseKeyOf(c.key, c.deadline)
      const rid = runIdOf(c.key, c.deadline)
      const res = await this.sql.query<{ fencing_token: string | number }>(
        `INSERT INTO cloud_leases (lease_key, worker_id, run_id, epoch, fencing_token, expires_at_ms)
         VALUES ($1, $2, $3, $4, 1, $5)
         ON CONFLICT (lease_key) DO UPDATE SET
           worker_id = EXCLUDED.worker_id,
           run_id = EXCLUDED.run_id,
           fencing_token = cloud_leases.fencing_token + 1,
           expires_at_ms = EXCLUDED.expires_at_ms,
           updated_at = now()
         WHERE cloud_leases.expires_at_ms <= $6
         RETURNING fencing_token`,
        [lk, this.workerId, rid, c.deadline.toString(), expiresAt, now],
      )
      if (res.rows.length > 0) {
        out.push({
          workflowKey: c.key,
          runId: rid,
          epoch: c.deadline,
          workerId: this.workerId,
          fencingToken: BigInt(res.rows[0].fencing_token),
          leaseExpiresAtMs: expiresAt,
        })
      }
    }
    return out
  }

  async renew(lease: Lease): Promise<Lease | undefined> {
    const lk = leaseKeyOf(lease.workflowKey, lease.epoch)
    const now = this.#now()
    const expiresAt = now + this.#leaseMs
    const res = await this.sql.query<{ fencing_token: string | number }>(
      `UPDATE cloud_leases
       SET expires_at_ms = $1, updated_at = now()
       WHERE lease_key = $2 AND worker_id = $3 AND fencing_token = $4 AND expires_at_ms > $5
       RETURNING fencing_token`,
      [expiresAt, lk, this.workerId, lease.fencingToken.toString(), now],
    )
    if (!res.rows.length) return undefined
    return { ...lease, leaseExpiresAtMs: expiresAt }
  }

  async release(lease: Lease): Promise<void> {
    const lk = leaseKeyOf(lease.workflowKey, lease.epoch)
    await this.sql.query(
      `DELETE FROM cloud_leases
       WHERE lease_key = $1 AND worker_id = $2 AND fencing_token = $3`,
      [lk, this.workerId, lease.fencingToken.toString()],
    )
  }
}

const REDIS_RENEW_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`

const REDIS_RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`

/**
 * Redis HA lease coordinator (`SET NX PX` + monotonic `INCR` fencing token + Lua CAS renew/release).
 */
export class RedisCloudCoordinator implements Coordinator {
  readonly #leaseMs: number
  readonly #prefix: string
  readonly #now: () => number

  constructor(
    private readonly redis: RedisLockClient,
    private readonly workerId: string,
    opts: { prefix?: string; leaseMs?: number; now?: () => number } = {},
  ) {
    this.#prefix = opts.prefix ?? "opentrigger:lease"
    this.#leaseMs = opts.leaseMs ?? 45_000
    this.#now = opts.now ?? Date.now
  }

  #lockKey(key: Hex, epoch: bigint): string {
    return `${this.#prefix}:${leaseKeyOf(key, epoch)}`
  }

  #fenceKey(key: Hex, epoch: bigint): string {
    return `${this.#prefix}:fence:${leaseKeyOf(key, epoch)}`
  }

  async acquire(candidates: readonly TriggerCandidate[], _head: bigint): Promise<Lease[]> {
    const out: Lease[] = []
    const now = this.#now()
    for (const c of candidates) {
      const lockKey = this.#lockKey(c.key, c.deadline)
      const token = BigInt(await this.redis.incr(this.#fenceKey(c.key, c.deadline)))
      const value = `${this.workerId}:${token.toString()}`
      const ok = await this.redis.set(lockKey, value, "PX", this.#leaseMs, "NX")
      if (ok === "OK") {
        out.push({
          workflowKey: c.key,
          runId: runIdOf(c.key, c.deadline),
          epoch: c.deadline,
          workerId: this.workerId,
          fencingToken: token,
          leaseExpiresAtMs: now + this.#leaseMs,
        })
      }
    }
    return out
  }

  async renew(lease: Lease): Promise<Lease | undefined> {
    const lockKey = this.#lockKey(lease.workflowKey, lease.epoch)
    const value = `${this.workerId}:${lease.fencingToken.toString()}`
    const ok = await this.redis.eval(REDIS_RENEW_LUA, 1, lockKey, value, this.#leaseMs)
    if (Number(ok) !== 1) return undefined
    return { ...lease, leaseExpiresAtMs: this.#now() + this.#leaseMs }
  }

  async release(lease: Lease): Promise<void> {
    const lockKey = this.#lockKey(lease.workflowKey, lease.epoch)
    const value = `${this.workerId}:${lease.fencingToken.toString()}`
    await this.redis.eval(REDIS_RELEASE_LUA, 1, lockKey, value)
  }
}

/**
 * In-memory SQL executor implementing the exact atomic semantics of `PostgresCloudCoordinator`
 * (for deterministic multi-replica unit tests without requiring a live Postgres instance).
 */
export class InMemoryCloudSql implements SqlExecutor {
  readonly #leases = new Map<string, { workerId: string; runId: string; epoch: string; fencingToken: bigint; expiresAtMs: number }>()

  async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<SqlQueryResult<T>> {
    const q = sql.trim().toUpperCase()
    if (q.startsWith("CREATE TABLE")) return { rows: [] }

    if (q.startsWith("INSERT INTO CLOUD_LEASES")) {
      const [lk, workerId, runId, epoch, expiresAt, now] = params as [string, string, string, string, number, number]
      const existing = this.#leases.get(lk)
      if (!existing) {
        this.#leases.set(lk, { workerId, runId, epoch, fencingToken: 1n, expiresAtMs: Number(expiresAt) })
        return { rows: [{ fencing_token: "1" } as unknown as T] }
      }
      if (existing.expiresAtMs <= Number(now)) {
        const nextToken = existing.fencingToken + 1n
        this.#leases.set(lk, { workerId, runId, epoch, fencingToken: nextToken, expiresAtMs: Number(expiresAt) })
        return { rows: [{ fencing_token: nextToken.toString() } as unknown as T] }
      }
      return { rows: [] }
    }

    if (q.startsWith("UPDATE CLOUD_LEASES")) {
      const [expiresAt, lk, workerId, token, now] = params as [number, string, string, string, number]
      const existing = this.#leases.get(lk)
      if (
        existing &&
        existing.workerId === workerId &&
        existing.fencingToken === BigInt(token) &&
        existing.expiresAtMs > Number(now)
      ) {
        existing.expiresAtMs = Number(expiresAt)
        return { rows: [{ fencing_token: existing.fencingToken.toString() } as unknown as T] }
      }
      return { rows: [] }
    }

    if (q.startsWith("DELETE FROM CLOUD_LEASES")) {
      const [lk, workerId, token] = params as [string, string, string]
      const existing = this.#leases.get(lk)
      if (existing && existing.workerId === workerId && existing.fencingToken === BigInt(token)) {
        this.#leases.delete(lk)
      }
      return { rows: [] }
    }

    throw new Error(`InMemoryCloudSql: unsupported query: ${sql.slice(0, 80)}`)
  }
}
