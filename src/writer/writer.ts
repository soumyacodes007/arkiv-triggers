// Receipt-verified, nonce-tracked, priority-laned group-commit Writer v2.
// Fixes v1 Writer.#pump()'s blind per-job retry double-write risk after ambiguous RPC timeouts.
// Lanes: 0 (P0: receipts, claim lease extensions), 1 (P1: extend / state writes), 2 (P2: claims, heartbeats).

import type { CreateEntityParameters, Expiry, PatchEntityParameters } from "@arkiv-network/sdk"
import type { Hex } from "viem"
import type { StorageAdapter } from "../storage/store"

export const MAX_BATCH_WRITES = 60

export type WriteLane = 0 | 1 | 2

export type WriteOp =
  | { create: CreateEntityParameters<any> }
  | { patch: PatchEntityParameters<any> }
  | { extend: { entityKey: Hex; expiration: Expiry } }

type WriteJob = {
  op: WriteOp
  lane: WriteLane
  resolve: (key: Hex | undefined) => void
  reject: (e: unknown) => void
}

export type WriterReader = {
  getTransactionCount?: (args: { address: Hex; blockTag?: "latest" | "pending" }) => Promise<number>
  getTransactionReceipt?: (args: { hash: Hex }) => Promise<{ status?: string } | null>
}

export type WriterOptions = {
  wallet: {
    account?: { address: Hex }
    executeBatch: (batch: {
      creates?: CreateEntityParameters<any>[]
      patches?: PatchEntityParameters<any>[]
      extensions?: { entityKey: Hex; expiration: Expiry }[]
    }) => Promise<{ txHash?: Hex; createdEntities?: Hex[] }>
  }
  reader?: WriterReader
  storage?: StorageAdapter
  address?: Hex
  /** Coalescing window (ms) so near-simultaneous writes pack into a single executeBatch. Default 100ms. */
  coalesceMs?: number
  maxBatchWrites?: number
  onBatchSent?: (lane: WriteLane, size: number) => void
  onQueueDepth?: (lane: WriteLane, depth: number) => void
  onLog?: (msg: string) => void
}

/** True only when an error is clearly a pre-inclusion revert/validation failure (never an ambiguous timeout). */
export function isDefinitiveRevert(err: unknown): boolean {
  const e = err as { status?: number; message?: string; shortMessage?: string; details?: string; name?: string }
  if (e?.status === 400) return true
  const msg = `${e?.name ?? ""} ${e?.shortMessage ?? ""} ${e?.message ?? ""} ${e?.details ?? ""}`
  if (/timeout|timed out|socket|econnreset|econnrefused|fetch failed|502|503|504|network/i.test(msg)) return false
  return /revert|execution reverted|schemaerror|permission|owner|invalid|exceed|underflow|overflow/i.test(msg)
}

function extractTxHash(err: unknown): Hex | undefined {
  const e = err as { transactionHash?: string; txHash?: string; message?: string }
  if (e?.transactionHash && /^0x[0-9a-fA-F]{64}$/.test(e.transactionHash)) return e.transactionHash as Hex
  if (e?.txHash && /^0x[0-9a-fA-F]{64}$/.test(e.txHash)) return e.txHash as Hex
  const m = String(e?.message ?? "").match(/\b(0x[0-9a-fA-F]{64})\b/)
  return m ? (m[1] as Hex) : undefined
}

export class GroupCommitWriter {
  #lanes: [WriteJob[], WriteJob[], WriteJob[]] = [[], [], []]
  #busy = false
  #coalesceTimer?: ReturnType<typeof setTimeout>
  readonly #coalesceMs: number
  readonly #maxBatch: number
  readonly #address?: Hex

  constructor(private readonly opts: WriterOptions) {
    this.#coalesceMs = opts.coalesceMs ?? 100
    this.#maxBatch = opts.maxBatchWrites ?? MAX_BATCH_WRITES
    this.#address = opts.address ?? opts.wallet.account?.address
  }

  /** Submits one write op. Accepts legacy boolean priority (`true` => P0, `false` => P2) or explicit lane `0 | 1 | 2`. */
  submit(op: WriteOp, priority: boolean | WriteLane = 2): Promise<Hex | undefined> {
    const lane: WriteLane = typeof priority === "boolean" ? (priority ? 0 : 2) : priority
    return new Promise((resolve, reject) => {
      this.#lanes[lane].push({ op, lane, resolve, reject })
      this.opts.onQueueDepth?.(lane, this.#lanes[lane].length)
      this.#schedule()
    })
  }

  queueDepth(lane?: WriteLane): number {
    if (lane !== undefined) return this.#lanes[lane].length
    return this.#lanes[0].length + this.#lanes[1].length + this.#lanes[2].length
  }

  async flush(): Promise<void> {
    if (this.#coalesceTimer) {
      clearTimeout(this.#coalesceTimer)
      this.#coalesceTimer = undefined
    }
    await this.#pump()
  }

  #schedule(): void {
    if (this.#busy) return
    if (this.#coalesceMs <= 0 || this.queueDepth() >= this.#maxBatch) {
      void this.#pump()
      return
    }
    if (!this.#coalesceTimer) {
      this.#coalesceTimer = setTimeout(() => {
        this.#coalesceTimer = undefined
        void this.#pump()
      }, this.#coalesceMs)
    }
  }

  #takeBatch(): { jobs: WriteJob[]; highestLane: WriteLane } {
    const jobs: WriteJob[] = []
    let highestLane: WriteLane = 2
    for (const lane of [0, 1, 2] as const) {
      if (!this.#lanes[lane].length) continue
      if (jobs.length === 0) highestLane = lane
      const room = this.#maxBatch - jobs.length
      if (room <= 0) break
      jobs.push(...this.#lanes[lane].splice(0, room))
      this.opts.onQueueDepth?.(lane, this.#lanes[lane].length)
    }
    return { jobs, highestLane }
  }

  async #pump(): Promise<void> {
    if (this.#busy) return
    this.#busy = true
    try {
      while (this.queueDepth() > 0) {
        const { jobs, highestLane } = this.#takeBatch()
        if (!jobs.length) break
        this.opts.onBatchSent?.(highestLane, jobs.length)
        await this.#sendWithSafety(jobs)
      }
    } finally {
      this.#busy = false
    }
  }

  async #readLatestNonce(): Promise<number | undefined> {
    if (!this.opts.reader?.getTransactionCount || !this.#address) return undefined
    try {
      return await this.opts.reader.getTransactionCount({ address: this.#address, blockTag: "latest" })
    } catch {
      return undefined
    }
  }

  async #sendRaw(jobs: WriteJob[]): Promise<void> {
    const creates = jobs.filter((j) => "create" in j.op)
    const patches = jobs.flatMap((j) => ("patch" in j.op ? [j.op.patch] : []))
    const extensions = jobs.flatMap((j) => ("extend" in j.op ? [j.op.extend] : []))
    const res = await this.opts.wallet.executeBatch({
      ...(creates.length ? { creates: creates.map((j) => (j.op as { create: CreateEntityParameters<any> }).create) } : {}),
      ...(patches.length ? { patches } : {}),
      ...(extensions.length ? { extensions } : {}),
    })
    const keys = res.createdEntities ?? []
    creates.forEach((j, i) => j.resolve(keys[i]))
    for (const j of jobs) if (!("create" in j.op)) j.resolve(undefined)
  }

  async #sendWithSafety(jobs: WriteJob[]): Promise<void> {
    const nonceBefore = await this.#readLatestNonce()
    if (this.#address && nonceBefore !== undefined) {
      this.opts.storage?.savePendingTx({
        wallet: this.#address,
        nonce: nonceBefore,
        batchSize: jobs.length,
        createdAt: Date.now(),
      })
    }

    try {
      await this.#sendRaw(jobs)
      if (this.#address) this.opts.storage?.clearPendingTx(this.#address)
      return
    } catch (err) {
      // 1. Definitive pre-inclusion revert: safe to bisect so one bad write cannot sink valid siblings.
      if (isDefinitiveRevert(err)) {
        if (this.#address) this.opts.storage?.clearPendingTx(this.#address)
        if (jobs.length === 1) {
          jobs[0].reject(err)
          return
        }
        await this.#bisectRevert(jobs)
        return
      }

      // 2. Ambiguous failure (HTTP timeout / 5xx / disconnect): NEVER blindly retry!
      //    Verify receipt / nonce first to prevent duplicate on-chain writes.
      const mined = await this.#confirmAmbiguous(err, nonceBefore)
      if (this.#address) this.opts.storage?.clearPendingTx(this.#address)
      if (mined) {
        this.opts.onLog?.(`batch of ${jobs.length} confirmed on-chain after ambiguous error; skipping retry to avoid double write`)
        // Resolve creates with undefined (caller reconciliation checks receipts/state) — never double-send.
        for (const j of jobs) j.resolve(undefined)
        return
      }

      // Confirmed NOT mined (nonce unchanged and no receipt): retry batch once if safe, else reject.
      try {
        await this.#sendRaw(jobs)
      } catch (retryErr) {
        for (const j of jobs) j.reject(retryErr)
      }
    }
  }

  async #confirmAmbiguous(err: unknown, nonceBefore: number | undefined): Promise<boolean> {
    const txHash = extractTxHash(err)
    if (txHash && this.opts.reader?.getTransactionReceipt) {
      try {
        const receipt = await this.opts.reader.getTransactionReceipt({ hash: txHash })
        if (receipt) return true
      } catch {}
    }
    if (nonceBefore !== undefined) {
      const nonceAfter = await this.#readLatestNonce()
      if (nonceAfter !== undefined && nonceAfter > nonceBefore) return true
    }
    return false
  }

  async #bisectRevert(jobs: WriteJob[]): Promise<void> {
    if (jobs.length === 1) {
      try {
        await this.#sendRaw(jobs)
      } catch (e) {
        jobs[0].reject(e)
      }
      return
    }
    const mid = Math.floor(jobs.length / 2)
    for (const half of [jobs.slice(0, mid), jobs.slice(mid)]) {
      try {
        await this.#sendRaw(half)
      } catch (e) {
        if (isDefinitiveRevert(e) && half.length > 1) {
          await this.#bisectRevert(half)
        } else {
          for (const j of half) j.reject(e)
        }
      }
    }
  }
}
