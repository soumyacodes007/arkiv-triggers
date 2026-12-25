// Cross-chain EVM L2 event listener (`evm.event` trigger).
// Uses confirmation lag, chunked getLogs pagination, bounded txHash:logIndex deduplication,
// optional ABI event decoding, safe ExprNode filtering, and pluggable checkpoint persistence.
// Browser-safe (zero node:* imports).

import { type AbiEvent, type Hex, decodeEventLog } from "viem"
import { type ExprNode, evaluateExpr } from "../engine/expr"
import type { EvmChainPreset } from "../network/registry"
import { BoundedSet } from "../storage/lru"
import type { StorageAdapter } from "../storage/store"

export type EvmEventRuleConfig = {
  id: string
  chainId: number
  address: Hex | Hex[]
  eventAbi?: AbiEvent
  topics?: (Hex | Hex[] | null)[]
  where?: ExprNode
}

export type EvmTriggerEvent = {
  ruleId: string
  chainId: number
  chainSlug: string
  address: Hex
  blockNumber: bigint
  transactionHash: Hex
  logIndex: number
  eventName?: string
  args: Record<string, unknown>
  topics: readonly Hex[]
  data: Hex
}

export type EvmLogReader = {
  getBlockNumber: () => Promise<bigint>
  getLogs: (params: {
    address?: Hex | Hex[]
    topics?: (Hex | Hex[] | null)[]
    fromBlock: bigint
    toBlock: bigint
  }) => Promise<any[]>
}

export type EvmEventListenerOptions = {
  chain: EvmChainPreset
  reader: EvmLogReader
  storage?: Pick<StorageAdapter, "getCheckpoint" | "setCheckpoint">
  confirmationBlocks?: number
  maxLogRangeBlocks?: bigint
  startBlock?: bigint
  dedupeMaxSize?: number
}

function normalizeAddresses(addr: Hex | Hex[]): string[] {
  return (Array.isArray(addr) ? addr : [addr]).map((a) => a.toLowerCase())
}

function normalizeArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {}
  if (Array.isArray(raw)) {
    const out: Record<string, unknown> = {}
    raw.forEach((v, i) => {
      out[String(i)] = v
    })
    return out
  }
  return { ...(raw as Record<string, unknown>) }
}

export class EvmEventListener {
  readonly chain: EvmChainPreset
  readonly #reader: EvmLogReader
  readonly #storage?: Pick<StorageAdapter, "getCheckpoint" | "setCheckpoint">
  readonly #confirmationBlocks: bigint
  readonly #maxLogRangeBlocks: bigint
  readonly #checkpointKey: string
  readonly #dedupe: BoundedSet<string>
  readonly #rules = new Map<string, EvmEventRuleConfig>()
  #cursor?: bigint

  constructor(opts: EvmEventListenerOptions) {
    this.chain = opts.chain
    this.#reader = opts.reader
    this.#storage = opts.storage
    this.#confirmationBlocks = BigInt(opts.confirmationBlocks ?? opts.chain.confirmationBlocks)
    this.#maxLogRangeBlocks = opts.maxLogRangeBlocks ?? opts.chain.maxLogRangeBlocks
    this.#checkpointKey = `evm:${opts.chain.slug}`
    this.#cursor = opts.startBlock !== undefined ? opts.startBlock - 1n : undefined
    this.#dedupe = new BoundedSet<string>({ maxSize: opts.dedupeMaxSize ?? 50_000 })
  }

  addRule(rule: EvmEventRuleConfig): void {
    if (rule.chainId !== this.chain.chainId) {
      throw new Error(`Rule "${rule.id}" chainId ${rule.chainId} does not match listener chainId ${this.chain.chainId}`)
    }
    this.#rules.set(rule.id, rule)
  }

  removeRule(id: string): boolean {
    return this.#rules.delete(id)
  }

  rules(): EvmEventRuleConfig[] {
    return [...this.#rules.values()]
  }

  get cursor(): bigint | undefined {
    return this.#cursor ?? this.#storage?.getCheckpoint(this.#checkpointKey)
  }

  async pollOnce(onEvent?: (ev: EvmTriggerEvent) => Promise<void> | void): Promise<EvmTriggerEvent[]> {
    const activeRules = this.rules()
    if (!activeRules.length) return []

    const head = await this.#reader.getBlockNumber()
    const safeHead = head > this.#confirmationBlocks ? head - this.#confirmationBlocks : 0n

    if (this.#cursor === undefined) {
      const saved = this.#storage?.getCheckpoint(this.#checkpointKey)
      if (saved !== undefined) {
        this.#cursor = saved
      } else {
        this.#cursor = safeHead
        this.#storage?.setCheckpoint(this.#checkpointKey, safeHead)
        return []
      }
    }

    if (safeHead <= this.#cursor) return []

    const matched: EvmTriggerEvent[] = []
    let from = this.#cursor + 1n
    while (from <= safeHead) {
      const to = from + this.#maxLogRangeBlocks - 1n < safeHead ? from + this.#maxLogRangeBlocks - 1n : safeHead

      for (const rule of activeRules) {
        const logs = await this.#reader.getLogs({
          address: rule.address,
          ...(rule.topics ? { topics: rule.topics } : {}),
          fromBlock: from,
          toBlock: to,
        })
        const allowedAddrs = new Set(normalizeAddresses(rule.address))

        for (const log of logs) {
          const address = String(log.address ?? "") as Hex
          if (!allowedAddrs.has(address.toLowerCase())) continue

          const txHash = String(log.transactionHash ?? "0x") as Hex
          const logIndex = Number(log.logIndex ?? 0)
          const dedupeKey = `${rule.id}:${txHash.toLowerCase()}:${logIndex}`
          if (this.#dedupe.has(dedupeKey)) continue

          const blockNumber = typeof log.blockNumber === "bigint" ? log.blockNumber : BigInt(log.blockNumber ?? to)
          const topics = (Array.isArray(log.topics) ? log.topics : []) as Hex[]
          const data = (typeof log.data === "string" ? log.data : "0x") as Hex

          let eventName: string | undefined
          let args: Record<string, unknown> = {}
          if (rule.eventAbi) {
            try {
              const decoded = decodeEventLog({
                abi: [rule.eventAbi],
                data,
                topics: topics as [Hex, ...Hex[]],
              })
              eventName = decoded.eventName
              args = normalizeArgs(decoded.args)
            } catch {
              continue
            }
          }

          if (rule.where) {
            const ok = evaluateExpr(rule.where, {
              event: args,
              log: { address, blockNumber, transactionHash: txHash, logIndex },
            })
            if (!ok) continue
          }

          this.#dedupe.add(dedupeKey)
          const ev: EvmTriggerEvent = {
            ruleId: rule.id,
            chainId: this.chain.chainId,
            chainSlug: this.chain.slug,
            address,
            blockNumber,
            transactionHash: txHash,
            logIndex,
            eventName,
            args,
            topics,
            data,
          }
          matched.push(ev)
          if (onEvent) await onEvent(ev)
        }
      }

      this.#cursor = to
      this.#storage?.setCheckpoint(this.#checkpointKey, to)
      from = to + 1n
    }

    return matched
  }
}
