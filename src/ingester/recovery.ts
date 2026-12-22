// Bounded missed-block recovery queue (Pending -> Recovering -> Recovered | Failed).
// Aborts triggered by graceful shutdown reset Recovering -> Pending without burning retries.

import type { RecoveryPolicy } from "../network/registry"
import type { RecoveryChunk, StorageAdapter } from "../storage/store"

export class MissedBlockRecovery {
  constructor(
    private readonly storage: StorageAdapter,
    private readonly network: string,
    private readonly policy: RecoveryPolicy,
    private readonly maxAttempts = 5,
  ) {}

  /** Plans chunked recovery for `[lastProcessed + 1, safeHead]`, dropping chunks older than maxBlockAge. */
  planGap(lastProcessed: bigint, safeHead: bigint): number {
    if (!this.policy.enabled || safeHead <= lastProcessed) return 0
    const minAllowed = safeHead > this.policy.maxBlockAge ? safeHead - this.policy.maxBlockAge + 1n : 0n
    this.storage.pruneRecoveryOlderThan(this.network, minAllowed)

    const start = lastProcessed + 1n < minAllowed ? minAllowed : lastProcessed + 1n
    if (start > safeHead) return 0

    const step = this.policy.batchSizeBlocks > 0n ? this.policy.batchSizeBlocks : 100n
    let created = 0
    for (let from = start; from <= safeHead; from += step) {
      const to = from + step - 1n > safeHead ? safeHead : from + step - 1n
      this.storage.enqueueRecovery(this.network, from, to)
      created++
    }
    return created
  }

  /** Resets any chunks left in `recovering` state (e.g. after a crash or SIGTERM). */
  resetInFlight(): number {
    return this.storage.resetRecoveringToPending(this.network)
  }

  /** Processes at most `policy.maxBlocksPerRun` blocks across pending chunks so live head is never starved. */
  async runStep(
    processRange: (fromBlock: bigint, toBlock: bigint, signal?: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<{ blocksRecovered: number; chunksRecovered: number; cancelled: boolean }> {
    if (!this.policy.enabled) return { blocksRecovered: 0, chunksRecovered: 0, cancelled: false }

    const pending = this.storage.listRecoveryChunks(this.network, ["pending"])
    let budget = this.policy.maxBlocksPerRun
    let blocksRecovered = 0
    let chunksRecovered = 0

    for (const chunk of pending) {
      if (signal?.aborted) return { blocksRecovered, chunksRecovered, cancelled: true }
      if (budget <= 0) break

      const span = Number(chunk.toBlock - chunk.fromBlock + 1n)
      // Process up to budget blocks; keep remaining tail in pending via an exact sub-range.
      if (span > budget) {
        const splitTo = chunk.fromBlock + BigInt(budget) - 1n
        this.storage.updateRecoveryChunk(chunk.id, { status: "recovering" })
        try {
          await processRange(chunk.fromBlock, splitTo, signal)
          if (signal?.aborted) {
            this.storage.updateRecoveryChunk(chunk.id, { status: "pending" })
            return { blocksRecovered, chunksRecovered, cancelled: true }
          }
          // Mark original chunk recovered and enqueue remaining tail.
          this.storage.updateRecoveryChunk(chunk.id, { status: "recovered" })
          this.storage.enqueueRecovery(this.network, splitTo + 1n, chunk.toBlock)
          blocksRecovered += budget
          budget = 0
        } catch (e) {
          if (signal?.aborted || (e as Error)?.name === "AbortError") {
            this.storage.updateRecoveryChunk(chunk.id, { status: "pending" })
            return { blocksRecovered, chunksRecovered, cancelled: true }
          }
          this.#recordFailure(chunk, e)
          break
        }
        continue
      }

      this.storage.updateRecoveryChunk(chunk.id, { status: "recovering" })
      try {
        await processRange(chunk.fromBlock, chunk.toBlock, signal)
        if (signal?.aborted) {
          this.storage.updateRecoveryChunk(chunk.id, { status: "pending" })
          return { blocksRecovered, chunksRecovered, cancelled: true }
        }
        this.storage.updateRecoveryChunk(chunk.id, { status: "recovered" })
        blocksRecovered += span
        chunksRecovered++
        budget -= span
      } catch (e) {
        if (signal?.aborted || (e as Error)?.name === "AbortError") {
          this.storage.updateRecoveryChunk(chunk.id, { status: "pending" })
          return { blocksRecovered, chunksRecovered, cancelled: true }
        }
        this.#recordFailure(chunk, e)
        break
      }
    }

    return { blocksRecovered, chunksRecovered, cancelled: false }
  }

  pendingChunks(): RecoveryChunk[] {
    return this.storage.listRecoveryChunks(this.network, ["pending", "recovering"])
  }

  #recordFailure(chunk: RecoveryChunk, err: unknown): void {
    const attempts = chunk.attempts + 1
    const msg = (err as Error)?.message?.slice(0, 200) ?? String(err)
    this.storage.updateRecoveryChunk(chunk.id, {
      status: attempts >= this.maxAttempts ? "failed" : "pending",
      attempts,
      error: msg,
    })
  }
}
