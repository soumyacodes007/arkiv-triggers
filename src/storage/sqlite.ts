// Zero-dependency SQLite storage adapter using Node 22+/24+ built-in `node:sqlite`.
// Falls back cleanly to MemoryStorageAdapter if `node:sqlite` is unavailable in the runtime.

import { MemoryStorageAdapter, type EndpointHealth, type PendingTxRecord, type RecoveryChunk, type RecoveryStatus, type StorageAdapter } from "./store"

const norm = (s: string) => s.toLowerCase()

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS checkpoints (
  network TEXT PRIMARY KEY,
  block TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS deletions (
  entity_key TEXT PRIMARY KEY,
  block TEXT NOT NULL,
  tx_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_deletions_block ON deletions(block);

CREATE TABLE IF NOT EXISTS done_rules (
  rule_key TEXT PRIMARY KEY,
  fired_at_block TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_done_block ON done_rules(fired_at_block);

CREATE TABLE IF NOT EXISTS recovery_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network TEXT NOT NULL,
  from_block TEXT NOT NULL,
  to_block TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recovery_net_status ON recovery_chunks(network, status);

CREATE TABLE IF NOT EXISTS endpoint_health (
  key TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  first_failure_at INTEGER,
  opened_at INTEGER,
  last_success_at INTEGER,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS pending_txs (
  wallet TEXT PRIMARY KEY,
  nonce INTEGER NOT NULL,
  tx_hash TEXT,
  batch_size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`

class SqliteStorageAdapter implements StorageAdapter {
  #db: any

  constructor(db: any) {
    this.#db = db
    this.#db.exec("PRAGMA journal_mode = WAL;")
    this.#db.exec("PRAGMA synchronous = NORMAL;")
    this.#db.exec(SCHEMA_SQL)
  }

  getCheckpoint(network: string): bigint | undefined {
    const row = this.#db.prepare("SELECT block FROM checkpoints WHERE network = ?").get(norm(network)) as { block: string } | undefined
    return row ? BigInt(row.block) : undefined
  }

  setCheckpoint(network: string, block: bigint): void {
    const prev = this.getCheckpoint(network)
    if (prev !== undefined && block <= prev) return
    this.#db
      .prepare("INSERT INTO checkpoints (network, block, updated_at) VALUES (?, ?, ?) ON CONFLICT(network) DO UPDATE SET block = excluded.block, updated_at = excluded.updated_at")
      .run(norm(network), block.toString(), Date.now())
  }

  recordDeletion(entityKey: string, block: bigint, txHash?: string): void {
    this.#db
      .prepare("INSERT INTO deletions (entity_key, block, tx_hash) VALUES (?, ?, ?) ON CONFLICT(entity_key) DO UPDATE SET block = excluded.block, tx_hash = COALESCE(excluded.tx_hash, deletions.tx_hash)")
      .run(norm(entityKey), block.toString(), txHash ?? null)
  }

  wasDeleted(entityKey: string, sinceBlock?: bigint): boolean {
    const row = this.#db.prepare("SELECT block FROM deletions WHERE entity_key = ?").get(norm(entityKey)) as { block: string } | undefined
    if (!row) return false
    return sinceBlock === undefined || BigInt(row.block) >= sinceBlock
  }

  pruneDeletionsBefore(block: bigint): number {
    const res = this.#db.prepare("DELETE FROM deletions WHERE CAST(block AS INTEGER) < ?").run(Number(block))
    return Number(res.changes ?? 0)
  }

  markDone(ruleKey: string, firedAtBlock: bigint): void {
    this.#db
      .prepare("INSERT INTO done_rules (rule_key, fired_at_block) VALUES (?, ?) ON CONFLICT(rule_key) DO UPDATE SET fired_at_block = excluded.fired_at_block")
      .run(norm(ruleKey), firedAtBlock.toString())
  }

  isDone(ruleKey: string): boolean {
    const row = this.#db.prepare("SELECT 1 FROM done_rules WHERE rule_key = ?").get(norm(ruleKey))
    return !!row
  }

  pruneDoneBefore(block: bigint): number {
    const res = this.#db.prepare("DELETE FROM done_rules WHERE CAST(fired_at_block AS INTEGER) < ?").run(Number(block))
    return Number(res.changes ?? 0)
  }

  enqueueRecovery(network: string, fromBlock: bigint, toBlock: bigint): number {
    const res = this.#db
      .prepare("INSERT INTO recovery_chunks (network, from_block, to_block, status, attempts, updated_at) VALUES (?, ?, ?, 'pending', 0, ?)")
      .run(norm(network), fromBlock.toString(), toBlock.toString(), Date.now())
    return Number(res.lastInsertRowid)
  }

  listRecoveryChunks(network: string, statuses?: RecoveryStatus[]): RecoveryChunk[] {
    const net = norm(network)
    let rows: any[]
    if (statuses?.length) {
      const marks = statuses.map(() => "?").join(", ")
      rows = this.#db
        .prepare(`SELECT * FROM recovery_chunks WHERE network = ? AND status IN (${marks}) ORDER BY CAST(from_block AS INTEGER) ASC, id ASC`)
        .all(net, ...statuses)
    } else {
      rows = this.#db
        .prepare("SELECT * FROM recovery_chunks WHERE network = ? ORDER BY CAST(from_block AS INTEGER) ASC, id ASC")
        .all(net)
    }
    return rows.map((r) => ({
      id: Number(r.id),
      network: r.network,
      fromBlock: BigInt(r.from_block),
      toBlock: BigInt(r.to_block),
      status: r.status as RecoveryStatus,
      attempts: Number(r.attempts),
      lastError: r.last_error ?? undefined,
      updatedAt: Number(r.updated_at),
    }))
  }

  updateRecoveryChunk(id: number, patch: { status: RecoveryStatus; attempts?: number; error?: string }): void {
    const cur = this.#db.prepare("SELECT attempts, last_error FROM recovery_chunks WHERE id = ?").get(id) as
      | { attempts: number; last_error: string | null }
      | undefined
    if (!cur) return
    this.#db
      .prepare("UPDATE recovery_chunks SET status = ?, attempts = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(patch.status, patch.attempts ?? cur.attempts, patch.error ?? cur.last_error ?? null, Date.now(), id)
  }

  resetRecoveringToPending(network: string): number {
    const res = this.#db
      .prepare("UPDATE recovery_chunks SET status = 'pending', updated_at = ? WHERE network = ? AND status = 'recovering'")
      .run(Date.now(), norm(network))
    return Number(res.changes ?? 0)
  }

  pruneRecoveryOlderThan(network: string, minBlock: bigint): number {
    const res = this.#db
      .prepare("DELETE FROM recovery_chunks WHERE network = ? AND status != 'recovered' AND CAST(to_block AS INTEGER) < ?")
      .run(norm(network), Number(minBlock))
    return Number(res.changes ?? 0)
  }

  getEndpointHealth(key: string): EndpointHealth | undefined {
    const r = this.#db.prepare("SELECT * FROM endpoint_health WHERE key = ?").get(norm(key)) as any
    if (!r) return undefined
    return {
      key: r.key,
      state: r.state,
      consecutiveFailures: Number(r.consecutive_failures),
      firstFailureAt: r.first_failure_at ?? undefined,
      openedAt: r.opened_at ?? undefined,
      lastSuccessAt: r.last_success_at ?? undefined,
      lastError: r.last_error ?? undefined,
    }
  }

  setEndpointHealth(key: string, health: EndpointHealth): void {
    this.#db
      .prepare(
        `INSERT INTO endpoint_health (key, state, consecutive_failures, first_failure_at, opened_at, last_success_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           state = excluded.state,
           consecutive_failures = excluded.consecutive_failures,
           first_failure_at = excluded.first_failure_at,
           opened_at = excluded.opened_at,
           last_success_at = excluded.last_success_at,
           last_error = excluded.last_error`,
      )
      .run(
        norm(key),
        health.state,
        health.consecutiveFailures,
        health.firstFailureAt ?? null,
        health.openedAt ?? null,
        health.lastSuccessAt ?? null,
        health.lastError ?? null,
      )
  }

  savePendingTx(tx: PendingTxRecord): void {
    this.#db
      .prepare(
        `INSERT INTO pending_txs (wallet, nonce, tx_hash, batch_size, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(wallet) DO UPDATE SET
           nonce = excluded.nonce,
           tx_hash = excluded.tx_hash,
           batch_size = excluded.batch_size,
           created_at = excluded.created_at`,
      )
      .run(norm(tx.wallet), tx.nonce, tx.txHash ?? null, tx.batchSize, tx.createdAt)
  }

  getPendingTx(wallet: string): PendingTxRecord | undefined {
    const r = this.#db.prepare("SELECT * FROM pending_txs WHERE wallet = ?").get(norm(wallet)) as any
    if (!r) return undefined
    return {
      wallet: r.wallet,
      nonce: Number(r.nonce),
      txHash: r.tx_hash ?? undefined,
      batchSize: Number(r.batch_size),
      createdAt: Number(r.created_at),
    }
  }

  clearPendingTx(wallet: string): void {
    this.#db.prepare("DELETE FROM pending_txs WHERE wallet = ?").run(norm(wallet))
  }

  close(): void {
    try {
      this.#db.close()
    } catch {}
  }
}

/**
 * Opens a WAL-mode SQLite storage adapter using Node's built-in `node:sqlite`.
 * Falls back to `MemoryStorageAdapter` if `node:sqlite` is unavailable (e.g., older Node builds).
 */
export async function openSqliteStorage(path = ":memory:"): Promise<StorageAdapter> {
  try {
    const mod = await import("node:sqlite" as string)
    const db = new mod.DatabaseSync(path)
    return new SqliteStorageAdapter(db)
  } catch {
    return new MemoryStorageAdapter()
  }
}
