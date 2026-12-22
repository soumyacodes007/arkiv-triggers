// Persistent worker storage contract and zero-dependency in-memory adapter.
// Tracks block checkpoints, indexed deletions, finished rules, missed-block recovery chunks,
// webhook circuit-breaker health, and pending transaction state for nonce-safe Writer recovery.

import { BoundedCache } from "./lru"

export type RecoveryStatus = "pending" | "recovering" | "recovered" | "failed"

export type RecoveryChunk = {
  id: number
  network: string
  fromBlock: bigint
  toBlock: bigint
  status: RecoveryStatus
  attempts: number
  lastError?: string
  updatedAt: number
}

export type EndpointState = "closed" | "open" | "half_open"

export type EndpointHealth = {
  key: string
  state: EndpointState
  consecutiveFailures: number
  firstFailureAt?: number
  openedAt?: number
  lastSuccessAt?: number
  lastError?: string
}

export type PendingTxRecord = {
  wallet: string
  nonce: number
  txHash?: string
  batchSize: number
  createdAt: number
}

export interface StorageAdapter {
  getCheckpoint(network: string): bigint | undefined
  setCheckpoint(network: string, block: bigint): void

  recordDeletion(entityKey: string, block: bigint, txHash?: string): void
  wasDeleted(entityKey: string, sinceBlock?: bigint): boolean
  pruneDeletionsBefore(block: bigint): number

  markDone(ruleKey: string, firedAtBlock: bigint): void
  isDone(ruleKey: string): boolean
  pruneDoneBefore(block: bigint): number

  enqueueRecovery(network: string, fromBlock: bigint, toBlock: bigint): number
  listRecoveryChunks(network: string, statuses?: RecoveryStatus[]): RecoveryChunk[]
  updateRecoveryChunk(id: number, patch: { status: RecoveryStatus; attempts?: number; error?: string }): void
  resetRecoveringToPending(network: string): number
  pruneRecoveryOlderThan(network: string, minBlock: bigint): number

  getEndpointHealth(key: string): EndpointHealth | undefined
  setEndpointHealth(key: string, health: EndpointHealth): void

  savePendingTx(tx: PendingTxRecord): void
  getPendingTx(wallet: string): PendingTxRecord | undefined
  clearPendingTx(wallet: string): void

  close(): void
}

const norm = (s: string) => s.toLowerCase()

export class MemoryStorageAdapter implements StorageAdapter {
  #checkpoints = new Map<string, bigint>()
  #deletions = new BoundedCache<string, { block: bigint; txHash?: string }>({ maxSize: 100_000 })
  #done = new BoundedCache<string, bigint>({ maxSize: 50_000 })
  #chunks = new Map<number, RecoveryChunk>()
  #nextChunkId = 1
  #endpoints = new BoundedCache<string, EndpointHealth>({ maxSize: 10_000 })
  #pendingTxs = new Map<string, PendingTxRecord>()

  getCheckpoint(network: string): bigint | undefined {
    return this.#checkpoints.get(norm(network))
  }

  setCheckpoint(network: string, block: bigint): void {
    const k = norm(network)
    const prev = this.#checkpoints.get(k)
    if (prev === undefined || block > prev) this.#checkpoints.set(k, block)
  }

  recordDeletion(entityKey: string, block: bigint, txHash?: string): void {
    this.#deletions.set(norm(entityKey), { block, txHash })
  }

  wasDeleted(entityKey: string, sinceBlock?: bigint): boolean {
    const entry = this.#deletions.get(norm(entityKey))
    if (!entry) return false
    return sinceBlock === undefined || entry.block >= sinceBlock
  }

  pruneDeletionsBefore(block: bigint): number {
    let removed = 0
    for (const [k, v] of [...this.#deletions.entries()]) {
      if (v.block < block) {
        this.#deletions.delete(k)
        removed++
      }
    }
    return removed
  }

  markDone(ruleKey: string, firedAtBlock: bigint): void {
    this.#done.set(norm(ruleKey), firedAtBlock)
  }

  isDone(ruleKey: string): boolean {
    return this.#done.has(norm(ruleKey))
  }

  pruneDoneBefore(block: bigint): number {
    let removed = 0
    for (const [k, v] of [...this.#done.entries()]) {
      if (v < block) {
        this.#done.delete(k)
        removed++
      }
    }
    return removed
  }

  enqueueRecovery(network: string, fromBlock: bigint, toBlock: bigint): number {
    const id = this.#nextChunkId++
    this.#chunks.set(id, {
      id,
      network: norm(network),
      fromBlock,
      toBlock,
      status: "pending",
      attempts: 0,
      updatedAt: Date.now(),
    })
    return id
  }

  listRecoveryChunks(network: string, statuses?: RecoveryStatus[]): RecoveryChunk[] {
    const net = norm(network)
    const allowed = statuses ? new Set(statuses) : undefined
    return [...this.#chunks.values()]
      .filter((c) => c.network === net && (!allowed || allowed.has(c.status)))
      .sort((a, b) => (a.fromBlock < b.fromBlock ? -1 : a.fromBlock > b.fromBlock ? 1 : a.id - b.id))
      .map((c) => ({ ...c }))
  }

  updateRecoveryChunk(id: number, patch: { status: RecoveryStatus; attempts?: number; error?: string }): void {
    const c = this.#chunks.get(id)
    if (!c) return
    c.status = patch.status
    if (patch.attempts !== undefined) c.attempts = patch.attempts
    if (patch.error !== undefined) c.lastError = patch.error
    c.updatedAt = Date.now()
  }

  resetRecoveringToPending(network: string): number {
    const net = norm(network)
    let count = 0
    for (const c of this.#chunks.values()) {
      if (c.network === net && c.status === "recovering") {
        c.status = "pending"
        c.updatedAt = Date.now()
        count++
      }
    }
    return count
  }

  pruneRecoveryOlderThan(network: string, minBlock: bigint): number {
    const net = norm(network)
    let count = 0
    for (const [id, c] of this.#chunks) {
      if (c.network === net && c.toBlock < minBlock && c.status !== "recovered") {
        this.#chunks.delete(id)
        count++
      }
    }
    return count
  }

  getEndpointHealth(key: string): EndpointHealth | undefined {
    const h = this.#endpoints.get(norm(key))
    return h ? { ...h } : undefined
  }

  setEndpointHealth(key: string, health: EndpointHealth): void {
    this.#endpoints.set(norm(key), { ...health, key: norm(key) })
  }

  savePendingTx(tx: PendingTxRecord): void {
    this.#pendingTxs.set(norm(tx.wallet), { ...tx, wallet: norm(tx.wallet) })
  }

  getPendingTx(wallet: string): PendingTxRecord | undefined {
    const tx = this.#pendingTxs.get(norm(wallet))
    return tx ? { ...tx } : undefined
  }

  clearPendingTx(wallet: string): void {
    this.#pendingTxs.delete(norm(wallet))
  }

  close(): void {
    // Nothing to release for in-memory storage.
  }
}
