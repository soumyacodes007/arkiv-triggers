// First-class Monitoring Engine (Wave 2 / v0.3):
//   - collection.expiring  (query-driven keep-alive sets)
//   - monitor.anomaly      (sliding-window burst/spike threshold)
//   - monitor.heartbeat    (dead-man's switch for silent agents/indexers)
//   - monitor.wallet       (low-$GLM balance alerting)
//   - cooldown & digest    (anti-spam alert buffering)

import { type Hex, parseEther } from "viem"
import type { MonitorDefinitionV2, MonitorSeverity } from "../schema-v2"
import { evaluateExpr } from "./expr"

export type MonitorMatch = {
  monitorSlug: string
  severity: MonitorSeverity
  kind: MonitorDefinitionV2["watch"]["kind"]
  block: bigint
  summary: string
  entityKeys?: Hex[]
  data: Record<string, unknown>
}

export type IndexedMonitorEvent = {
  event: string
  block: bigint
  entityKey?: Hex
  data: Record<string, unknown>
}

export type DigestBucket = {
  monitorSlug: string
  severity: MonitorSeverity
  kind: MonitorDefinitionV2["watch"]["kind"]
  firstAtMs: number
  lastAtMs: number
  windowMs: number
  maxBatch: number
  items: MonitorMatch[]
}

export class MonitorEngine {
  readonly #events: IndexedMonitorEvent[] = []
  readonly #lastHeartbeat = new Map<string, bigint>()
  readonly #cooldowns = new Map<string, number>()
  readonly #digests = new Map<string, DigestBucket>()
  readonly #now: () => number

  constructor(opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? Date.now
  }

  /** Records an indexed Arkiv chain event for sliding-window anomaly evaluation. */
  recordEvent(ev: IndexedMonitorEvent): void {
    this.#events.push(ev)
    if (this.#events.length > 50_000) this.#events.splice(0, this.#events.length - 50_000)
  }

  /** Records a heartbeat ping for a dead-man's switch monitor slug. */
  recordHeartbeat(monitorSlug: string, block: bigint): void {
    const prev = this.#lastHeartbeat.get(monitorSlug)
    if (prev === undefined || block > prev) this.#lastHeartbeat.set(monitorSlug, block)
  }

  /** Drops an event from cooldown suppression if outside `cooldownSec`. */
  #checkAndMarkCooldown(slug: string, key: string, cooldownSec?: number): boolean {
    if (!cooldownSec || cooldownSec <= 0) return true
    const ck = `${slug}:${key}`
    const now = this.#now()
    const last = this.#cooldowns.get(ck)
    if (last !== undefined && now - last < cooldownSec * 1000) return false
    this.#cooldowns.set(ck, now)
    return true
  }

  /** Evaluates a `collection.expiring` monitor over candidate entities. */
  evaluateCollectionExpiring(
    monitor: MonitorDefinitionV2,
    entities: readonly { key: Hex; expiresAt: bigint; [k: string]: unknown }[],
    head: bigint,
  ): MonitorMatch[] {
    if (monitor.paused || monitor.watch.kind !== "collection.expiring") return []
    const lead = BigInt(monitor.watch.leadBlocks)
    const out: MonitorMatch[] = []

    for (const e of entities) {
      const remaining = e.expiresAt - head
      if (remaining > lead) continue
      if (monitor.watch.filter && !evaluateExpr(monitor.watch.filter, e)) continue
      if (monitor.where && !evaluateExpr(monitor.where, { trigger: { entity: e } })) continue
      if (!this.#checkAndMarkCooldown(monitor.slug, e.key.toLowerCase(), monitor.cooldownSec)) continue

      out.push({
        monitorSlug: monitor.slug,
        severity: monitor.severity,
        kind: "collection.expiring",
        block: head,
        summary: `${monitor.name}: entity ${e.key.slice(0, 10)}… expires in ${remaining} blocks`,
        entityKeys: [e.key],
        data: { entityKey: e.key, expiresAt: e.expiresAt.toString(), remainingBlocks: remaining.toString() },
      })
    }
    return out
  }

  /** Evaluates a `monitor.anomaly` sliding window threshold. */
  evaluateAnomaly(monitor: MonitorDefinitionV2, head: bigint): MonitorMatch | undefined {
    if (monitor.paused || monitor.watch.kind !== "monitor.anomaly") return undefined
    const { event, filter, threshold, windowBlocks } = monitor.watch
    const minBlock = head > BigInt(windowBlocks) ? head - BigInt(windowBlocks) : 0n

    const hits = this.#events.filter((ev) => {
      if (ev.block < minBlock || ev.block > head) return false
      if (ev.event !== event) return false
      if (filter && !evaluateExpr(filter, ev.data)) return false
      return true
    })

    if (hits.length < threshold) return undefined
    if (!this.#checkAndMarkCooldown(monitor.slug, `window:${event}`, monitor.cooldownSec)) return undefined

    return {
      monitorSlug: monitor.slug,
      severity: monitor.severity,
      kind: "monitor.anomaly",
      block: head,
      summary: `${monitor.name}: ${hits.length} ${event} events in last ${windowBlocks} blocks (threshold ${threshold})`,
      entityKeys: hits.flatMap((h) => (h.entityKey ? [h.entityKey] : [])).slice(0, 20),
      data: { event, count: hits.length, threshold, windowBlocks },
    }
  }

  /** Evaluates a `monitor.heartbeat` dead-man's switch. */
  evaluateHeartbeat(monitor: MonitorDefinitionV2, head: bigint): MonitorMatch | undefined {
    if (monitor.paused || monitor.watch.kind !== "monitor.heartbeat") return undefined
    const last = this.#lastHeartbeat.get(monitor.slug)
    if (last === undefined) return undefined
    const silentBlocks = head - last
    if (silentBlocks < BigInt(monitor.watch.expectedWithinBlocks)) return undefined
    if (!this.#checkAndMarkCooldown(monitor.slug, `silent:${last}`, monitor.cooldownSec)) return undefined

    return {
      monitorSlug: monitor.slug,
      severity: monitor.severity,
      kind: "monitor.heartbeat",
      block: head,
      summary: `${monitor.name}: no heartbeat for ${silentBlocks} blocks (limit ${monitor.watch.expectedWithinBlocks})`,
      data: { lastSeenBlock: last.toString(), silentBlocks: silentBlocks.toString(), expectedWithinBlocks: monitor.watch.expectedWithinBlocks },
    }
  }

  /** Evaluates a `monitor.wallet` low-GLM balance check. */
  evaluateWallet(
    monitor: MonitorDefinitionV2,
    balancesWei: Record<string, bigint>,
    head: bigint,
  ): MonitorMatch[] {
    if (monitor.paused || monitor.watch.kind !== "monitor.wallet") return []
    const thresholdWei = parseEther(monitor.watch.minBalanceGlm)
    const out: MonitorMatch[] = []

    for (const addr of monitor.watch.addresses) {
      const bal = balancesWei[addr] ?? balancesWei[addr.toLowerCase()]
      if (bal === undefined || bal >= thresholdWei) continue
      if (!this.#checkAndMarkCooldown(monitor.slug, addr.toLowerCase(), monitor.cooldownSec)) continue

      out.push({
        monitorSlug: monitor.slug,
        severity: monitor.severity,
        kind: "monitor.wallet",
        block: head,
        summary: `${monitor.name}: ${addr.slice(0, 10)}… below ${monitor.watch.minBalanceGlm} GLM`,
        data: { address: addr, balanceWei: bal.toString(), minBalanceGlm: monitor.watch.minBalanceGlm },
      })
    }
    return out
  }

  /** Buffers a match into its digest bucket if `monitor.digest` is configured; otherwise returns it immediately. */
  bufferForDigest(monitor: MonitorDefinitionV2, match: MonitorMatch): MonitorMatch | undefined {
    if (!monitor.digest || monitor.digest.windowSec <= 0) return match
    const now = this.#now()
    const windowMs = monitor.digest.windowSec * 1000
    const maxBatch = monitor.digest.maxBatch ?? 100
    const bucket = this.#digests.get(monitor.slug) ?? {
      monitorSlug: monitor.slug,
      severity: monitor.severity,
      kind: monitor.watch.kind,
      firstAtMs: now,
      lastAtMs: now,
      windowMs,
      maxBatch,
      items: [],
    }
    bucket.lastAtMs = now
    bucket.items.push(match)
    this.#digests.set(monitor.slug, bucket)

    if (bucket.items.length >= maxBatch) {
      return this.#collapseBucket(bucket)
    }
    return undefined
  }

  /** Flushes all digest buckets whose window has elapsed. */
  flushDigests(nowMs = this.#now()): MonitorMatch[] {
    const out: MonitorMatch[] = []
    for (const bucket of [...this.#digests.values()]) {
      if (nowMs - bucket.firstAtMs >= bucket.windowMs) {
        out.push(this.#collapseBucket(bucket))
      }
    }
    return out
  }

  #collapseBucket(bucket: DigestBucket): MonitorMatch {
    this.#digests.delete(bucket.monitorSlug)
    const keys = bucket.items.flatMap((i) => i.entityKeys ?? []).slice(0, 20)
    const lastBlock = bucket.items[bucket.items.length - 1]?.block ?? 0n
    return {
      monitorSlug: bucket.monitorSlug,
      severity: bucket.severity,
      kind: bucket.kind,
      block: lastBlock,
      summary: `[Digest] ${bucket.items.length} alerts from ${bucket.monitorSlug}`,
      entityKeys: keys,
      data: {
        digest: true,
        count: bucket.items.length,
        firstAtMs: bucket.firstAtMs,
        lastAtMs: bucket.lastAtMs,
        samples: bucket.items.slice(0, 5).map((i) => i.summary),
      },
    }
  }
}
