// startWorker: watches rules on Arkiv, fires them at the right moment, and signs receipts.
//
// Phase 1 (v0.2) hardening:
//   - NetworkConfig registry + weighted multi-RPC failover (fast 429 failover, quota tracking)
//   - Single shared BlockClock min-heap broadcaster (replaces per-deadline 500ms getBlockNumber loops)
//   - Continuous EventIngester + SQLite checkpointing + bounded MissedBlockRecovery (O(1) wasDeleted)
//   - Bounded LRU/TTL caches for done, targets, and backoff (prevents unbounded RSS growth)
//   - Receipt-verified, nonce-tracked, P0/P1/P2 GroupCommitWriter (eliminates timeout double-writes)
//   - PolicyEngine seam (LocalPolicyEngine blocks free public `extend` wallet drain by default)
//   - Decoupled SealKeyProvider (`sealed:v2:` with AAD + legacy `sealed:v1:` support)
//   - Decoupled per-rule receipt submission (eliminates head-of-line blocking in fireAt)
//   - EndpointCircuitBreaker + Prometheus MetricsRegistry + secret-redacting structured logger

import { ExpirationTime, type Expiry, type Expression, createPublicClient, createWalletClient, str, u64 } from "@arkiv-network/sdk"
import { and, eq, gte } from "@arkiv-network/sdk/query"
import { type Hex, encodePacked, http, keccak256 } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { RUNNERS, startTelegramLinking } from "./actions/index"
import type { ActionOutcome } from "./actions/types"
import { selectFairBatch } from "./coord/fair-queue"
import { CLOUD_COORDINATOR_SQL, InMemoryCloudSql, PostgresCloudCoordinator, RedisCloudCoordinator } from "./coord/cloud"
import { LocalSingleCoordinator, OnChainHrwCoordinator, rendezvousRank, shouldClaimAtBlock } from "./coord/onchain-hrw"
import { fromAccountSigner } from "./crypto/signer"
import { EndpointCircuitBreaker } from "./delivery/circuit-breaker"
import { DEFAULT_RETRY_SCHEDULE_SEC, DELIVERY_DLQ_SQL, DeliveryQueue, MemoryDeliveryStore, PostgresDeliveryStore } from "./delivery/dlq"
import { createTelegramHttpHandler, handleTelegramWebhook, verifyTelegramSecret } from "./delivery/telegram-webhook"
import { runArchiveCold } from "./engine/archive"
import { WorkflowEngine } from "./engine/dag"
import { MonitorEngine } from "./engine/monitor"
import { WaitpointManager } from "./engine/waitpoints"
import { followEvents } from "./feed"
import { PostgresGasTankStore } from "./policy/gas-tank"

export {
  WorkflowEngine,
  MonitorEngine,
  WaitpointManager,
  OnChainHrwCoordinator,
  LocalSingleCoordinator,
  runArchiveCold,
  // Wave 3 (v0.4) Cloud runtime exports
  PostgresCloudCoordinator,
  RedisCloudCoordinator,
  InMemoryCloudSql,
  CLOUD_COORDINATOR_SQL,
  PostgresGasTankStore,
  DeliveryQueue,
  MemoryDeliveryStore,
  PostgresDeliveryStore,
  DELIVERY_DLQ_SQL,
  DEFAULT_RETRY_SCHEDULE_SEC,
  handleTelegramWebhook,
  createTelegramHttpHandler,
  verifyTelegramSecret,
}
import { EventIngester } from "./ingester/ingester"
import { SharedBlockClock } from "./network/clock"
import { type NetworkConfig, type NetworkName, networkToChain, resolveNetwork } from "./network/registry"
import { createResilientFetch } from "./network/transport"
import { type LogFormat, createLogger } from "./obs/logger"
import { MetricsRegistry } from "./obs/metrics"
import type { PolicyEngine } from "./policy/interface"
import { LocalPolicyEngine } from "./policy/local"
import { describeError, pageAll } from "./query"
import {
  ACTIONS,
  ACTION_NAMES,
  type ActionName,
  type Claim,
  HeartbeatSchema,
  LIFETIMES,
  type Rule,
  TYPES,
  claimToCreate,
  claimWinner,
  deadlineOf,
  heartbeatAttributes,
  heartbeatToCreate,
  parseClaim,
  parseHeartbeat,
  parseReceipt,
  parseRule,
  receiptToCreate,
} from "./schema"
import { type SealKeyProvider, sealKeyProviderFromWorkerKey } from "./seal"
import { BoundedCache, BoundedSet } from "./storage/lru"
import { openSqliteStorage } from "./storage/sqlite"
import type { StorageAdapter } from "./storage/store"
import { GroupCommitWriter } from "./writer/writer"

export const WORKER_VERSION = "arkiv-triggers/0.2.0"
/** How far back each incremental receipt scan reaches, for receipts written a while after firing (retries). */
const RECEIPT_SCAN_MARGIN = 300n
/** Act on a claim only with at least this much lease left at the deadline (36 s: a 30 s action budget plus the receipt). */
const MIN_LEASE_SECONDS = 36
/** Claim this many blocks ahead of a deadline, so the claim is settled when the block arrives. */
const CLAIM_LEAD_BLOCKS = 8n
/** At most this many rules are fired together in one pass. */
const MAX_BATCH = 50

export type FireInfo = { deadline: bigint; firedAt: bigint; eventId: Hex }

export type WorkerOptions = {
  /** The worker's own wallet key. Never the user's main wallet. */
  privateKey: Hex
  /** "any": fire public rules and rules assigned to this worker. "own": only rules assigned to it. */
  mode?: "any" | "own"
  /** Network preset ("rabdi" | "tiramisu") or full NetworkConfig. */
  network?: NetworkName | NetworkConfig
  /** The owner's main wallet, and its signature linking it to this worker (for the dashboard). */
  operator?: Hex
  operatorSig?: Hex
  /** Independent X25519 sealing key provider (decoupled from EVM signing key). */
  sealKeyProvider?: SealKeyProvider
  /** Optional pluggable PolicyEngine (defaults to LocalPolicyEngine). */
  policy?: PolicyEngine
  /** Allow strangers to spend this worker's GLM via `extend` (only used with default LocalPolicyEngine). */
  allowPublicExtend?: boolean
  /** Optional allowlist of creators allowed to run restricted actions. */
  allowedCreators?: readonly Hex[]
  /** Maximum days allowed per extend action (default 90). */
  maxExtendDays?: number
  /** Optional SQLite database path (default ":memory:" for ephemeral/test runs). */
  dbPath?: string
  /** Optional custom StorageAdapter (overrides dbPath). */
  storage?: StorageAdapter
  /** Enables the Telegram action (and the /start linking bot when telegramLinking !== false). */
  telegramToken?: string
  /** Answer /start with a chat code. Default: on when telegramToken is set. Set false for HA multi-replica deployments. */
  telegramLinking?: boolean
  /** Run your own code when one of your own rules fires. Never called for public rules. */
  onFire?: (rule: Rule, info: FireInfo) => Promise<void> | void
  rpcUrl?: string
  wsUrl?: string
  accessKey?: string
  /** How often to check deadlines. Default 4000 ms (two blocks). */
  pollMs?: number
  /** Least time between two full rule reloads when the event feed says something changed (default 30 s). */
  reloadMs?: number
  /** How often to renew the heartbeat. Default 60000 ms. */
  heartbeatMs?: number
  /** Development only: let webhooks reach localhost and private addresses. */
  allowLocal?: boolean
  /** Only consider rules written with this `app` attribute (useful for tests). */
  app?: string
  logFormat?: LogFormat
  log?: (line: string) => void
  fetch?: typeof fetch
  /** Optional MetricsRegistry (one is created automatically if omitted). */
  metrics?: MetricsRegistry
}

export type WorkerStats = { rules: number; fired: number; failed: number; skipped: number; denied: number; lastBlock: bigint; heartbeat?: Hex }

export type WorkerHandle = {
  address: Hex
  /** The public key apps seal secrets to (also published in the heartbeat). */
  sealKey: Hex
  /** Active sealing key version. */
  sealKeyVer: number
  /** Prometheus metrics registry for /metrics. */
  metrics: MetricsRegistry
  /** True once startup load + checkpoint init + first heartbeat succeeded. */
  ready: () => boolean
  stats: () => WorkerStats
  /** One pass of the loop, for tests. */
  tick: () => Promise<void>
  stop: () => Promise<void>
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lower = (h: string) => h.toLowerCase()

export async function startWorker(opts: WorkerOptions): Promise<WorkerHandle> {
  const secretEnvList = [opts.privateKey, opts.telegramToken, opts.accessKey].filter((s): s is string => !!s)
  const logger = createLogger({
    format: opts.logFormat ?? "pretty",
    secrets: secretEnvList,
    sink: opts.log,
  })
  const log = (line: string) => logger.line(line)

  const baseNet = resolveNetwork(opts.network)
  const rpcUrl = opts.rpcUrl ?? baseNet.rpcUrls[0]?.url
  const wsUrl = opts.wsUrl ?? baseNet.rpcUrls[0]?.wsUrl
  const netConfig: NetworkConfig = {
    ...baseNet,
    rpcUrls: opts.rpcUrl
      ? [{ url: opts.rpcUrl, wsUrl, accessKey: opts.accessKey, weight: 100 }]
      : baseNet.rpcUrls.map((e) => ({ ...e, ...(opts.accessKey ? { accessKey: opts.accessKey } : {}) })),
  }
  const chain = networkToChain(netConfig)
  const metrics = opts.metrics ?? new MetricsRegistry()

  const mode = opts.mode ?? "any"
  const account = privateKeyToAccount(opts.privateKey)
  const signer = fromAccountSigner(account)
  const me = lower(account.address)
  const headers = opts.accessKey ? { "X-API-KEY": opts.accessKey } : undefined

  const resilientFetch = createResilientFetch(netConfig.rpcUrls, {
    fetchFn: opts.fetch ?? fetch,
    onQuota: (q) => {
      if (q.remaining !== undefined) {
        metrics.arkivQuotaRemaining.set(q.remaining, { network: netConfig.slug, endpoint: q.endpoint })
      }
    },
    onRequest: (m) => {
      metrics.rpcRequestsTotal.inc({ network: netConfig.slug, endpoint: m.endpoint, status: String(m.status) })
    },
  })

  const transport = () =>
    http(rpcUrl, {
      retryCount: 0,
      timeout: 30_000,
      fetchFn: resilientFetch,
      ...(headers ? { fetchOptions: { headers } } : {}),
    })

  const reader: any = createPublicClient({ chain, transport: transport() })
  const wallet: any = createWalletClient({ chain, transport: transport(), account })
  const storage: StorageAdapter = opts.storage ?? (await openSqliteStorage(opts.dbPath ?? ":memory:"))
  const writer = new GroupCommitWriter({
    wallet,
    reader,
    storage,
    address: account.address,
    coalesceMs: 100,
    onBatchSent: (lane, size) => metrics.writerBatchSize.observe(size, { lane: `p${lane}` }),
    onQueueDepth: (lane, depth) => metrics.writerPendingQueue.set(depth, { lane: `p${lane}` }),
    onLog: log,
  })
  const clock = new SharedBlockClock(reader, { blockTimeMs: netConfig.blockTimeMs })
  const sealProvider = opts.sealKeyProvider ?? sealKeyProviderFromWorkerKey(opts.privateKey)
  const policy: PolicyEngine =
    opts.policy ??
    new LocalPolicyEngine({
      mode,
      workerAddress: account.address,
      allowPublicExtend: opts.allowPublicExtend,
      allowedCreators: opts.allowedCreators,
      maxExtendDays: opts.maxExtendDays,
    })
  const circuitBreaker = new EndpointCircuitBreaker(storage, {
    onStateChange: (key, from, to) => {
      metrics.circuitBreakerOpen.set(to === "open" ? 1 : 0, { destination_hash: key.slice(0, 48) })
      logger.warn(`circuit breaker ${from} -> ${to}`, { endpoint: key })
    },
  })

  const fetchFn = opts.fetch ?? fetch
  const actions: ActionName[] = ACTION_NAMES.filter((a) => a !== "telegram" || !!opts.telegramToken)

  // Bounded LRU/TTL caches (prevents unbounded RSS growth over weeks of uptime).
  const rules = new Map<string, Rule>()
  const doneCache = new BoundedSet<string>({ maxSize: 50_000, ttlMs: 24 * 3_600_000 })
  const inFlight = new Set<string>()
  const backoff = new BoundedCache<string, bigint>({ maxSize: 20_000, ttlMs: 3_600_000 })
  const targets = new BoundedCache<string, { expiresAt?: bigint; gone: boolean; checkedAt: number }>({
    maxSize: 100_000,
    ttlMs: 2 * 3_600_000,
  })
  let onlineWorkers: Hex[] = [account.address]

  const stats: WorkerStats = { rules: 0, fired: 0, failed: 0, skipped: 0, denied: 0, lastBlock: 0n }
  let rulesDirty = true
  let lastLoad = 0
  const reloadMs = opts.reloadMs ?? 30_000
  let stopped = false
  let isReady = false
  let heartbeatKey: Hex | undefined
  let receiptScanFrom: bigint | undefined
  const abortController = new AbortController()

  const ingester = new EventIngester({
    reader,
    network: netConfig,
    storage,
    onDeleted: (entityKey) => {
      rulesDirty = true
      targets.delete(lower(entityKey))
    },
    onError: (err) => logger.warn(`event ingester: ${describeError(err, 120)}`),
  })

  const all = <T>(build: (c: any) => any, map: (e: any) => T | undefined, at?: bigint) => pageAll(reader, build, map, { at })
  const FULL = { $key: true, $creator: true, $owner: true, $createdAt: true, $expiresAt: true, $attributes: true } as const

  const isDone = (ruleKeyLower: string) => doneCache.has(ruleKeyLower) || storage.isDone(ruleKeyLower)
  const markDone = (ruleKeyLower: string, firedAt: bigint) => {
    doneCache.add(ruleKeyLower)
    storage.markDone(ruleKeyLower, firedAt)
  }

  /** Rules this worker may fire, by its mode and the rule's `worker` field. */
  function mayFire(rule: Rule): boolean {
    const assigned = lower(rule.worker)
    if (assigned !== "any" && assigned !== me) return false
    if (mode === "own" && assigned !== me) return false
    if (rule.action === "telegram" && !opts.telegramToken) return false
    return true
  }

  async function loadRules() {
    const where: Expression<any>[] = [eq("type", str(TYPES.rule))]
    if (opts.app) where.push(eq("app", str(opts.app)))
    const found = await all((c) => c.select(FULL).where(and(where)), parseRule)
    rules.clear()
    for (const r of found) if (mayFire(r)) rules.set(lower(r.key), r)

    const head: bigint = await reader.getBlockNumber()
    clock.notifyBlock(head)
    const rw: Expression<any>[] = [eq("type", str(TYPES.receipt))]
    if (receiptScanFrom !== undefined) {
      rw.push(gte("firedat", u64(receiptScanFrom > RECEIPT_SCAN_MARGIN ? receiptScanFrom - RECEIPT_SCAN_MARGIN : 0n)))
    }
    const receipts = await all((c) => c.select({ $key: true, $creator: true, $attributes: true }).where(and(rw)), parseReceipt, head)
    for (const r of receipts) markDone(lower(r.rule), r.firedAt)
    receiptScanFrom = head

    // Refresh online peer workers for Rendezvous Hashing (HRW) staggered claim slots.
    if (mode === "any") {
      try {
        const beats = await all(
          (c) => c.select({ $key: true, $creator: true, $expiresAt: true, $attributes: true }).where(eq("type", str(TYPES.heartbeat))),
          parseHeartbeat,
        )
        const peers = beats
          .filter((b) => b.mode === "any" && b.expiresAt > head)
          .map((b) => b.worker)
        onlineWorkers = peers.length ? [...new Set([account.address, ...peers])] : [account.address]
      } catch {
        // Keep previous onlineWorkers list on transient RPC failure.
      }
    }

    stats.rules = rules.size
    rulesDirty = false
    lastLoad = Date.now()
  }

  /** A target's expiry, cached with LRU/TTL bounds; firing always re-reads it fresh. */
  async function targetState(target: Hex, fresh = false, head?: bigint) {
    const k = lower(target)
    const cached = targets.get(k)
    const far = cached?.expiresAt !== undefined && head !== undefined && cached.expiresAt - head > 300n
    if (cached && !fresh && Date.now() - cached.checkedAt < (far ? 600_000 : 30_000)) return cached
    let state: { expiresAt?: bigint; gone: boolean; checkedAt: number }
    try {
      const e = await reader.getEntity(target)
      state = { expiresAt: (e.$expiresAt ?? e.expiresAt) as bigint, gone: false, checkedAt: Date.now() }
    } catch (e) {
      if ((e as Error)?.name !== "NoEntityFoundError") throw e
      state = { expiresAt: cached?.expiresAt, gone: true, checkedAt: Date.now() }
    }
    targets.set(k, state)
    return state
  }

  async function timeText(block: bigint): Promise<string> {
    const d = await clock.toDate(block)
    return d.toISOString().replace("T", " ").slice(0, 16) + " UTC"
  }

  type Due = { rule: Rule; deadline: bigint }
  type Ready = Due & { skip: boolean; reason: string; targetExpiresAt?: bigint }
  type Held = Due & { claimKey: Hex; leaseEnds: bigint }

  /** Every live claim on the chain for active contenders, grouped by rule. */
  async function liveClaims(): Promise<Map<string, Claim[]>> {
    const out = new Map<string, Claim[]>()
    const claims = await all((c) => c.select({ $key: true, $createdAt: true, $expiresAt: true, $attributes: true }).where(eq("type", str(TYPES.claim))), parseClaim)
    for (const c of claims) out.set(lower(c.rule), [...(out.get(lower(c.rule)) ?? []), c])
    return out
  }

  /** Is the rule due now, and should it fire or be recorded as skipped? Undefined: not due after all. */
  async function confirm({ rule, deadline }: Due, head: bigint): Promise<Ready | undefined> {
    if (rule.trigger.on === "block") return { rule, deadline, skip: false, reason: "block reached" }
    const t = await targetState(rule.trigger.target, true)
    if (!t.gone) {
      if (deadlineOf(rule.trigger, t.expiresAt) > head) return undefined // extended: due again at its new deadline
      return { rule, deadline, skip: false, reason: "target is about to expire", targetExpiresAt: t.expiresAt }
    }
    // O(1) local lookup from EventIngester index (falls back to bounded log check only if predating boot).
    if (await ingester.wasDeleted(rule.trigger.target, rule.createdAt, head)) {
      return { rule, deadline, skip: true, reason: "the target was deleted before it expired", targetExpiresAt: t.expiresAt }
    }
    return { rule, deadline, skip: false, reason: "target expired", targetExpiresAt: t.expiresAt }
  }

  async function fireBatch(items: Due[], head: bigint) {
    for (const it of items) inFlight.add(lower(it.rule.key))
    try {
      // 1. Apply Rendezvous Hashing (HRW) staggered claim slots when multiple public workers are online:
      //    Primary claims at deadline - 8, Backup waits silently until deadline - 3.
      const before = await liveClaims()
      const toClaim: Due[] = []
      const contenders: Due[] = []
      for (const it of items) {
        const k = lower(it.rule.key)
        const w = claimWinner(before.get(k) ?? [])
        if (w) {
          if (lower(w.worker) === me) contenders.push(it)
          else backoff.set(k, w.expiresAt)
          continue
        }
        if (mode === "any" && lower(it.rule.worker) === "any" && onlineWorkers.length > 1) {
          const rank = rendezvousRank(account.address, it.rule.key, it.deadline, onlineWorkers)
          if (!shouldClaimAtBlock(rank, head, it.deadline)) continue
        }
        toClaim.push(it)
      }
      if (toClaim.length) {
        await Promise.all(toClaim.map((r) => writer.submit({ create: claimToCreate(r.rule.key, account.address, r.deadline) }, 2)))
        contenders.push(...toClaim)
      }
      if (!contenders.length) return

      // 2. Wait until our claims are visible in queries so rival claims from <= block are visible too.
      const mineVisible = (m: Map<string, Claim[]>, r: Due) => (m.get(lower(r.rule.key)) ?? []).some((c) => lower(c.worker) === me)
      let claims = await liveClaims()
      for (let i = 0; i < 10 && !contenders.every((r) => mineVisible(claims, r)); i++) {
        await sleep(1_000)
        claims = await liveClaims()
      }
      const won: Held[] = []
      for (const r of contenders) {
        if (!mineVisible(claims, r)) continue
        const w = claimWinner(claims.get(lower(r.rule.key)) ?? [])!
        if (lower(w.worker) === me) won.push({ ...r, claimKey: w.key, leaseEnds: w.expiresAt })
        else backoff.set(lower(r.rule.key), w.expiresAt)
      }

      // 3. Fire each deadline independently using the single shared BlockClock min-heap.
      const deadlines = [...new Set(won.map((r) => r.deadline))]
      await Promise.all(deadlines.map((d) => fireAt(d, won.filter((r) => r.deadline === d))))
    } catch (e) {
      log(`batch of ${items.length}: ${describeError(e)}`)
    } finally {
      for (const it of items) inFlight.delete(lower(it.rule.key))
    }
  }

  async function fireAt(deadline: bigint, held: Held[]) {
    const now = await clock.waitUntil(deadline, abortController.signal)
    if (stopped) return

    const minLeaseBlocks = clock.secondsToBlocks(MIN_LEASE_SECONDS)
    const claimBlocks = clock.secondsToBlocks(LIFETIMES.claimSeconds)

    const short = held.filter((r) => r.leaseEnds - now < minLeaseBlocks && r.leaseEnds - now >= 3n)
    if (short.length) {
      await Promise.all(
        short.map((r) => writer.submit({ extend: { entityKey: r.claimKey, expiration: ExpirationTime.fromSeconds(LIFETIMES.claimSeconds) } }, 0)),
      )
      for (const r of short) r.leaseEnds = now + claimBlocks
    }
    const leased = held.filter((r) => {
      if (r.leaseEnds - now >= minLeaseBlocks) return true
      backoff.set(lower(r.rule.key), r.leaseEnds)
      return false
    })

    const confirmed = await Promise.all(
      leased.map((r) => confirm(r, now).catch((e) => void log(`rule ${r.rule.key.slice(0, 10)}…: ${(e as Error).message}`))),
    )
    const ready = confirmed.filter((r): r is Ready => !!r)
    if (!ready.length) return

    const from = deadline > RECEIPT_SCAN_MARGIN ? deadline - RECEIPT_SCAN_MARGIN : 0n
    const finished = new Set(
      await all(
        (c) => c.select({ $key: true, $attributes: true }).where(and(eq("type", str(TYPES.receipt)), gte("firedat", u64(from)))),
        (e) => lower(String((e.$attributes ?? e.attributes)?.rule?.value ?? "")),
      ),
    )
    const acting = ready.filter((r) => {
      if (!finished.has(lower(r.rule.key))) return true
      markDone(lower(r.rule.key), now)
      return false
    })
    if (!acting.length) return

    // Decoupled per-rule execution & P0 receipt submission: a slow 25s webhook never delays receipts
    // for fast sibling rules sharing the same deadline block.
    await Promise.all(
      acting.map(async (r) => {
        let status: "ok" | "failed" | "skipped"
        let result: ActionOutcome["result"]
        let reason = r.reason

        if (r.skip) {
          status = "skipped"
          result = { attempts: 0 }
        } else {
          const decision = await policy.canExecute({ rule: r.rule, creator: r.rule.creator })
          if (!decision.allowed) {
            status = "skipped"
            reason = `policy denied (${decision.code}): ${decision.reason}`
            result = { attempts: 0, error: decision.reason.slice(0, 200) }
            stats.denied++
            metrics.policyDeniedTotal.inc({ code: decision.code, action: r.rule.action })
          } else {
            const outcome = await runAction(r, now, decision.maxExtendDays).catch(
              (e): ActionOutcome => ({ ok: false, result: { error: (e as Error).message.slice(0, 200) } }),
            )
            status = outcome.ok ? "ok" : "failed"
            result = outcome.result
            await policy.onExecuted?.({ decision, rule: r.rule, creator: r.rule.creator, ok: outcome.ok }).catch(() => {})
          }
        }

        // Immediately enqueue receipt in P0 (coalesced cleanly inside Writer's window).
        await writer.submit(
          {
            create: receiptToCreate({
              rule: r.rule.key,
              ruleCreator: r.rule.creator,
              action: r.rule.action,
              status,
              deadline: r.deadline,
              firedAt: now,
              result,
              reason,
            }),
          },
          0,
        )

        markDone(lower(r.rule.key), now)
        metrics.runsTotal.inc({ status, action: r.rule.action })
        const lagBlocks = Number(now > r.deadline ? now - r.deadline : 0n)
        metrics.triggerLatencyBlocks.observe(lagBlocks, { network: netConfig.slug, trigkind: r.rule.trigger.on })
        if (status === "ok") stats.fired++
        else if (status === "failed") stats.failed++
        else stats.skipped++
        log(`${status} ${r.rule.action} for rule ${r.rule.key.slice(0, 10)}… (${reason}${result.error ? `: ${result.error}` : ""})`)
      }),
    )
  }

  async function runAction({ rule, deadline, targetExpiresAt }: Ready, firedAt: bigint, maxExtendDays?: number): Promise<ActionOutcome> {
    const eventId = keccak256(encodePacked(["bytes32", "uint64"], [rule.key, deadline]))
    const started = Date.now()
    const outcome = await RUNNERS[rule.action]({
      rule,
      deadline,
      firedAt,
      timeText: await timeText(deadline),
      eventId,
      account,
      signer,
      workerKey: opts.privateKey,
      sealKeyProvider: sealProvider,
      targetExpiresAt,
      blockTimeMs: clock.blockTimeMs,
      maxExtendDays: maxExtendDays ?? opts.maxExtendDays,
      circuitBreaker,
      wallet: {
        extendEntity: async (p: { entityKey: Hex; expiration: Expiry }) => {
          await writer.submit({ extend: p }, 1)
          return { expiresAt: await reader.getEntity(p.entityKey).then((e: any) => e.$expiresAt ?? e.expiresAt, () => undefined) }
        },
      },
      telegramToken: opts.telegramToken,
      allowLocal: opts.allowLocal,
      fetch: fetchFn,
    })
    if (rule.action === "webhook") {
      metrics.webhookDeliveryDurationSec.observe((Date.now() - started) / 1000, {
        status_class: outcome.ok ? "2xx" : "err",
      })
    }
    if (opts.onFire && lower(rule.worker) === me) {
      try {
        await opts.onFire(rule, { deadline, firedAt, eventId })
      } catch (e) {
        return { ok: false, result: { ...outcome.result, error: `onFire: ${(e as Error).message}`.slice(0, 200) } }
      }
    }
    return outcome
  }

  let ticking = false
  async function tick() {
    if (stopped || ticking) return
    ticking = true
    try {
      await pass()
    } finally {
      ticking = false
    }
  }

  async function pass() {
    const head: bigint = await reader.getBlockNumber()
    clock.notifyBlock(head)
    metrics.headBlock.set(Number(head), { network: netConfig.slug })

    // Synchronize EventIngester & drain bounded missed-block recovery queue.
    try {
      const { safeHead } = await ingester.syncTo(head, abortController.signal)
      const behind = Number(head > safeHead ? head - safeHead : 0n)
      metrics.blocksBehind.set(behind, { network: netConfig.slug })
      metrics.recoveryPendingChunks.set(ingester.recovery.pendingChunks().length, { network: netConfig.slug })
    } catch (e) {
      logger.warn(`ingester sync failed: ${describeError(e, 120)}`)
    }

    const since = Date.now() - lastLoad
    if ((rulesDirty && since >= reloadMs) || since >= 2 * reloadMs) await loadRules()

    // Sweep expired backoff entries cleanly.
    backoff.sweep()
    const open = [...rules].filter(([k]) => {
      if (isDone(k) || inFlight.has(k)) return false
      const wait = backoff.get(k)
      if (wait !== undefined && head > wait) {
        backoff.delete(k)
        return true
      }
      return wait === undefined
    })

    const targetsOf = open.flatMap(([, r]) => (r.trigger.on === "expire" ? [r.trigger.target] : []))
    for (let i = 0; i < targetsOf.length; i += 16) {
      await Promise.all(targetsOf.slice(i, i + 16).map((t) => targetState(t, false, head)))
    }

    const candidates: Due[] = []
    for (const [, rule] of open) {
      let deadline: bigint
      if (rule.trigger.on === "block") deadline = deadlineOf(rule.trigger)
      else {
        const t = await targetState(rule.trigger.target)
        if (t.expiresAt === undefined && t.gone) deadline = head
        else deadline = deadlineOf(rule.trigger, t.expiresAt)
      }
      if (deadline <= head + CLAIM_LEAD_BLOCKS) candidates.push({ rule, deadline })
    }
    // Weighted Fair Queuing across creators prevents one noisy creator from starving MAX_BATCH.
    const due = selectFairBatch(candidates, (d) => d.rule.creator, MAX_BATCH)
    if (due.length) void fireBatch(due, head)
    stats.lastBlock = head
  }

  // ---- heartbeat ------------------------------------------------------------------------------

  const heartbeatInput = () => ({
    version: WORKER_VERSION,
    mode,
    lastBlock: ingester.checkpoint ?? stats.lastBlock,
    actions,
    operator: opts.operator,
    operatorSig: opts.operatorSig,
    sealKey: sealProvider.publicKey,
    sealKeyVer: sealProvider.version,
  })

  async function heartbeat() {
    if (heartbeatKey) {
      try {
        const entityKey = heartbeatKey
        await Promise.all([
          writer.submit({ patch: { schema: HeartbeatSchema, entityKey, set: heartbeatAttributes(heartbeatInput()) as any } }, 2),
          writer.submit({ extend: { entityKey, expiration: ExpirationTime.fromSeconds(LIFETIMES.heartbeatSeconds) } }, 2),
        ])
        stats.heartbeat = heartbeatKey
        return
      } catch (e) {
        log(`heartbeat renewal failed (${describeError(e)}); writing a new one`)
      }
    }
    heartbeatKey = await writer.submit({ create: heartbeatToCreate(heartbeatInput()) }, 2)
    stats.heartbeat = heartbeatKey
  }

  // ---- start ----------------------------------------------------------------------------------

  const mine = await all((c) => c.select(FULL).where(eq("type", str(TYPES.heartbeat))).createdBy(account.address), parseHeartbeat)
  const latest = mine.sort((a, b) => (a.createdAt > b.createdAt ? -1 : 1))[0]
  if (latest) {
    const head = await reader.getBlockNumber()
    clock.notifyBlock(head)
    if (latest.expiresAt - head > 10n) heartbeatKey = latest.key
    const savedCheckpoint = storage.getCheckpoint(netConfig.slug)
    const resumeFrom = savedCheckpoint ?? latest.lastBlock
    if (savedCheckpoint === undefined && resumeFrom > 0n && resumeFrom < head) {
      // Seed real missed-block recovery gap from previous heartbeat (fixes v1 fake resume).
      ingester.recovery.planGap(resumeFrom, head > BigInt(netConfig.confirmationBlocks) ? head - BigInt(netConfig.confirmationBlocks) : head)
    }
    stats.lastBlock = resumeFrom
    log(`resuming from checkpoint block ${resumeFrom} (head ${head})`)
  } else {
    stats.lastBlock = await reader.getBlockNumber()
    clock.notifyBlock(stats.lastBlock)
  }
  await heartbeat()
  isReady = true

  // Start single shared block-clock poll loop (1 poll per blockTimeMs regardless of deadline count).
  clock.start(Math.max(1_000, netConfig.blockTimeMs))

  const stopEvents = wsUrl
    ? followEvents(
        wsUrl,
        {
          onEntityCreated: () => {
            rulesDirty = true
          },
          onEntityDeleted: (e: any) => {
            rulesDirty = true
            if (e?.entityKey) {
              targets.delete(lower(e.entityKey))
              const blk = typeof e.blockNumber === "bigint" ? e.blockNumber : clock.head
              storage.recordDeletion(e.entityKey, blk, e.transactionHash)
            }
          },
          onExpiryExtended: (e: any) => {
            const t = targets.get(lower(e.entityKey))
            if (t) targets.set(lower(e.entityKey), { ...t, expiresAt: e.expiresAt, gone: false })
          },
        },
        {
          onDown: (err) => {
            log(`event feed: ${describeError(err, 120)}; reconnecting`)
            rulesDirty = true
          },
        },
        { chain },
      )
    : () => {}

  const loop = setInterval(() => void tick().catch((e) => log(`tick: ${describeError(e)}`)), opts.pollMs ?? 4_000)
  const beat = setInterval(() => void heartbeat().catch((e) => log(`heartbeat: ${describeError(e)}`)), opts.heartbeatMs ?? LIFETIMES.heartbeatRenewSeconds * 1000)
  const stopLinking = opts.telegramToken && opts.telegramLinking !== false ? startTelegramLinking(opts.telegramToken, { fetch: fetchFn, log }) : undefined

  log(`worker running as ${account.address} on ${netConfig.slug} (mode ${mode}, actions ${actions.map((a) => ACTIONS[a].icon + " " + a).join(", ")})`)

  return {
    address: account.address,
    sealKey: sealProvider.publicKey,
    sealKeyVer: sealProvider.version,
    metrics,
    ready: () => isReady && !stopped,
    stats: () => ({ ...stats }),
    tick,
    stop: async () => {
      stopped = true
      isReady = false
      abortController.abort()
      clearInterval(loop)
      clearInterval(beat)
      clock.stop()
      stopEvents()
      stopLinking?.()
      ingester.recovery.resetInFlight()
      while (inFlight.size) await sleep(200)
      await writer.flush()
      if (!opts.storage) storage.close()
    },
  }
}
