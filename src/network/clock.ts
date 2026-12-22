// Single shared BlockClock broadcaster backed by a binary min-heap of block deadlines.
// Replaces per-deadline 500ms getBlockNumber() polling loops with ONE head tracker.
// Browser-safe (zero node:* imports).

import { type BlockClock, toDate } from "../time"

type Waiter = {
  targetBlock: bigint
  resolve: (block: bigint) => void
  reject: (err: Error) => void
  cancelled?: boolean
}

export type BlockClockReader = {
  getBlockNumber: () => Promise<bigint>
  getBlockTiming?: () => Promise<{ currentBlock: bigint; currentBlockTime: bigint | number; blockDuration?: bigint | number }>
}

export class SharedBlockClock {
  #reader: BlockClockReader
  #blockTimeMs: number
  #head = 0n
  #timing?: { clock: BlockClock; fetchedAt: number }
  #heap: Waiter[] = []
  #listeners = new Set<(block: bigint) => void>()
  #timer?: ReturnType<typeof setInterval>
  #polling = false
  #stopped = false

  constructor(reader: BlockClockReader, opts: { blockTimeMs?: number } = {}) {
    this.#reader = reader
    this.#blockTimeMs = opts.blockTimeMs ?? 2_000
  }

  get head(): bigint {
    return this.#head
  }

  get blockTimeMs(): number {
    return this.#blockTimeMs
  }

  get waiterCount(): number {
    return this.#heap.length
  }

  /** Subscribes to monotonic head advances. Returns unsubscribe function. */
  onBlock(fn: (block: bigint) => void): () => void {
    this.#listeners.add(fn)
    return () => this.#listeners.delete(fn)
  }

  /** Advances the known head monotonically and wakes all due min-heap waiters in O(k log N). */
  notifyBlock(block: bigint): void {
    if (block <= this.#head) return
    this.#head = block
    while (this.#heap.length && this.#heap[0].targetBlock <= block) {
      const w = this.#pop()!
      if (!w.cancelled) w.resolve(block)
    }
    for (const fn of this.#listeners) {
      try {
        fn(block)
      } catch {}
    }
  }

  /** Single poll against the reader's getBlockNumber(). Safe to call concurrently. */
  async pollOnce(): Promise<bigint> {
    if (this.#polling) return this.#head
    this.#polling = true
    try {
      const head = await this.#reader.getBlockNumber()
      this.notifyBlock(head)
      return this.#head
    } finally {
      this.#polling = false
    }
  }

  /** Starts the shared background poll loop (single RPC cadence regardless of deadline count). */
  start(pollMs?: number): void {
    if (this.#timer || this.#stopped) return
    const interval = Math.max(500, pollMs ?? this.#blockTimeMs)
    this.#timer = setInterval(() => {
      if (this.#stopped) return
      void this.pollOnce().catch(() => {})
    }, interval)
    if (typeof (this.#timer as any).unref === "function") (this.#timer as any).unref()
  }

  stop(): void {
    this.#stopped = true
    if (this.#timer) {
      clearInterval(this.#timer)
      this.#timer = undefined
    }
    // Resolve pending waiters with current head so shutdown never hangs.
    while (this.#heap.length) {
      const w = this.#pop()!
      if (!w.cancelled) w.resolve(this.#head)
    }
  }

  /** Waits until the shared head reaches `targetBlock` without spawning any extra RPC poller. */
  waitUntil(targetBlock: bigint, signal?: AbortSignal): Promise<bigint> {
    if (this.#head >= targetBlock || this.#stopped) return Promise.resolve(this.#head)
    if (signal?.aborted) return Promise.resolve(this.#head)
    return new Promise<bigint>((resolve, reject) => {
      const waiter: Waiter = { targetBlock, resolve, reject }
      const onAbort = () => {
        waiter.cancelled = true
        resolve(this.#head)
      }
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true })
        const origResolve = waiter.resolve
        waiter.resolve = (b) => {
          signal.removeEventListener("abort", onAbort)
          origResolve(b)
        }
      }
      this.#push(waiter)
    })
  }

  /** Converts a wall-clock duration in seconds into blocks using live/calibrated blockTimeMs. */
  secondsToBlocks(seconds: number): bigint {
    const perSec = Math.max(0.1, this.#blockTimeMs / 1000)
    return BigInt(Math.max(1, Math.round(seconds / perSec)))
  }

  /** Formats a block deadline using cached getBlockTiming() (refreshed at most once per 60s). */
  async toDate(block: bigint): Promise<Date> {
    if (this.#reader.getBlockTiming && (!this.#timing || Date.now() - this.#timing.fetchedAt > 60_000)) {
      const t = await this.#reader.getBlockTiming()
      const blockSeconds = t.blockDuration !== undefined && Number(t.blockDuration) > 0 ? Number(t.blockDuration) : this.#blockTimeMs / 1000
      this.#blockTimeMs = blockSeconds * 1000
      this.#timing = {
        clock: { block: t.currentBlock, timeMs: Number(t.currentBlockTime) * 1000, blockSeconds },
        fetchedAt: Date.now(),
      }
      this.notifyBlock(t.currentBlock)
    }
    const clock = this.#timing?.clock ?? { block: this.#head, timeMs: Date.now(), blockSeconds: this.#blockTimeMs / 1000 }
    return toDate(block, clock)
  }

  #push(w: Waiter): void {
    this.#heap.push(w)
    let i = this.#heap.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.#heap[p].targetBlock <= this.#heap[i].targetBlock) break
      ;[this.#heap[p], this.#heap[i]] = [this.#heap[i], this.#heap[p]]
      i = p
    }
  }

  #pop(): Waiter | undefined {
    const n = this.#heap.length
    if (!n) return undefined
    const top = this.#heap[0]
    const last = this.#heap.pop()!
    if (n > 1) {
      this.#heap[0] = last
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        const r = l + 1
        let smallest = i
        if (l < this.#heap.length && this.#heap[l].targetBlock < this.#heap[smallest].targetBlock) smallest = l
        if (r < this.#heap.length && this.#heap[r].targetBlock < this.#heap[smallest].targetBlock) smallest = r
        if (smallest === i) break
        ;[this.#heap[i], this.#heap[smallest]] = [this.#heap[smallest], this.#heap[i]]
        i = smallest
      }
    }
    return top
  }
}
