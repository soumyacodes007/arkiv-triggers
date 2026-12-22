// Continuous block-ordered event ingester backed by StorageAdapter.
// Persists EntityDeleted logs so confirmation-time wasDeleted() is an O(1) local lookup (0 RPC calls).

import { ENTITY_EVENTS_ABI } from "@arkiv-network/sdk"
import type { Hex } from "viem"
import type { NetworkConfig } from "../network/registry"
import type { StorageAdapter } from "../storage/store"
import { MissedBlockRecovery } from "./recovery"

const DELETED_EVENT = ENTITY_EVENTS_ABI.find((e: any) => e.type === "event" && e.name === "EntityDeleted") as any

export type IngesterReader = {
  getLogs: (args: {
    address: Hex
    event: any
    args?: Record<string, unknown>
    fromBlock: bigint
    toBlock: bigint
  }) => Promise<any[]>
}

export type EventIngesterOptions = {
  reader: IngesterReader
  network: NetworkConfig
  storage: StorageAdapter
  initialCheckpoint?: bigint
  onDeleted?: (entityKey: Hex, block: bigint) => void
  onError?: (err: unknown) => void
}

export class EventIngester {
  readonly recovery: MissedBlockRecovery
  readonly #reader: IngesterReader
  readonly #network: NetworkConfig
  readonly #storage: StorageAdapter
  readonly #onDeleted?: (entityKey: Hex, block: bigint) => void
  readonly #onError?: (err: unknown) => void
  #coveredFrom?: bigint
  #coveredTo?: bigint

  constructor(opts: EventIngesterOptions) {
    this.#reader = opts.reader
    this.#network = opts.network
    this.#storage = opts.storage
    this.#onDeleted = opts.onDeleted
    this.#onError = opts.onError
    this.recovery = new MissedBlockRecovery(opts.storage, opts.network.slug, opts.network.recovery)
    this.recovery.resetInFlight()

    const saved = opts.storage.getCheckpoint(opts.network.slug)
    const start = saved ?? opts.initialCheckpoint
    if (start !== undefined) {
      this.#coveredFrom = start
      this.#coveredTo = start
    }
  }

  get checkpoint(): bigint | undefined {
    return this.#storage.getCheckpoint(this.#network.slug)
  }

  /**
   * Synchronizes deletions up to `safeHead = head - confirmationBlocks`.
   * If a large gap exists (e.g., after downtime), slices the gap into bounded recovery chunks
   * and scans the live tip immediately so active deadlines are never starved.
   */
  async syncTo(head: bigint, signal?: AbortSignal): Promise<{ safeHead: bigint; recovered: number }> {
    const conf = BigInt(Math.max(0, this.#network.confirmationBlocks))
    const safeHead = head > conf ? head - conf : 0n
    const prev = this.checkpoint

    if (prev === undefined) {
      // First boot: anchor at safeHead and rely on bounded fallback scan for pre-boot rules.
      this.#storage.setCheckpoint(this.#network.slug, safeHead)
      this.#coveredFrom = safeHead
      this.#coveredTo = safeHead
      return { safeHead, recovered: 0 }
    }

    if (safeHead <= prev) return { safeHead, recovered: 0 }

    const gap = safeHead - prev
    const tipWindow = this.#network.recovery.batchSizeBlocks

    if (gap > tipWindow && this.#network.recovery.enabled) {
      const tipStart = safeHead - tipWindow + 1n
      // Queue historical gap [prev + 1, tipStart - 1] for bounded background recovery.
      if (tipStart - 1n > prev) {
        this.recovery.planGap(prev, tipStart - 1n)
      }
      await this.#scanDeletions(tipStart, safeHead, signal)
      this.#storage.setCheckpoint(this.#network.slug, safeHead)
      this.#coveredTo = safeHead
    } else {
      await this.#scanDeletions(prev + 1n, safeHead, signal)
      this.#storage.setCheckpoint(this.#network.slug, safeHead)
      if (this.#coveredFrom === undefined) this.#coveredFrom = prev + 1n
      this.#coveredTo = safeHead
    }

    const step = await this.recovery.runStep(
      async (from, to, sig) => {
        await this.#scanDeletions(from, to, sig)
      },
      signal,
    )
    if (this.recovery.pendingChunks().length === 0 && this.#coveredFrom !== undefined && prev < this.#coveredFrom) {
      this.#coveredFrom = prev
    }
    return { safeHead, recovered: step.blocksRecovered }
  }

  /**
   * Checks whether `target` was deleted since `fromBlock`.
   * Performs 0 RPC calls if the local index already covers `[fromBlock, safeHead]`.
   */
  async wasDeleted(target: Hex, fromBlock: bigint, head: bigint): Promise<boolean> {
    if (this.#storage.wasDeleted(target, fromBlock)) return true

    const conf = BigInt(Math.max(0, this.#network.confirmationBlocks))
    const safeHead = head > conf ? head - conf : 0n

    // If our continuous index covers the rule's pre-tip lifetime, only check the tiny unconfirmed tail if needed.
    const fullyIndexed =
      this.#coveredFrom !== undefined &&
      this.#coveredTo !== undefined &&
      this.#coveredFrom <= fromBlock &&
      this.#coveredTo >= safeHead

    if (fullyIndexed) {
      if (head <= this.#coveredTo!) return false
      return this.#queryTargetDeletion(target, this.#coveredTo! + 1n, head)
    }

    // Rule predates our local index (e.g., fresh worker boot): do a bounded targeted scan once and cache deletions.
    const hit = await this.#queryTargetDeletion(target, fromBlock, head)
    return hit
  }

  async #scanDeletions(fromBlock: bigint, toBlock: bigint, signal?: AbortSignal): Promise<void> {
    if (fromBlock > toBlock) return
    const step = this.#network.maxLogRangeBlocks > 0n ? this.#network.maxLogRangeBlocks : 10_000n
    for (let from = fromBlock; from <= toBlock; from += step) {
      if (signal?.aborted) return
      const to = from + step - 1n > toBlock ? toBlock : from + step - 1n
      try {
        const logs = await this.#reader.getLogs({
          address: this.#network.eventsAddress,
          event: DELETED_EVENT,
          fromBlock: from,
          toBlock: to,
        })
        for (const log of logs) {
          const entityKey = (log?.args?.entityKey ?? log?.topics?.[1]) as Hex | undefined
          if (!entityKey) continue
          const block = typeof log.blockNumber === "bigint" ? log.blockNumber : BigInt(log.blockNumber ?? to)
          this.#storage.recordDeletion(entityKey, block, log.transactionHash)
          this.#onDeleted?.(entityKey, block)
        }
      } catch (e) {
        this.#onError?.(e)
        throw e
      }
    }
  }

  async #queryTargetDeletion(target: Hex, fromBlock: bigint, toBlock: bigint): Promise<boolean> {
    const step = this.#network.maxLogRangeBlocks > 0n ? this.#network.maxLogRangeBlocks : 10_000n
    for (let from = fromBlock; from <= toBlock; from += step) {
      const to = from + step - 1n > toBlock ? toBlock : from + step - 1n
      const logs = await this.#reader.getLogs({
        address: this.#network.eventsAddress,
        event: DELETED_EVENT,
        args: { entityKey: target },
        fromBlock: from,
        toBlock: to,
      })
      if (logs.length) {
        const block = typeof logs[0].blockNumber === "bigint" ? logs[0].blockNumber : BigInt(logs[0].blockNumber ?? to)
        this.#storage.recordDeletion(target, block, logs[0].transactionHash)
        return true
      }
    }
    return false
  }
}
