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
import { RUNNERS, TelegramRateLimiter, startTelegramLinking } from "./actions/index"
import type { ActionOutcome } from "./actions/types"
import { createCloudApiHandler, verifyBearerToken } from "./cloud/api"
import { selectFairBatch } from "./coord/fair-queue"
import type { Coordinator } from "./coord/interface"
import { CLOUD_COORDINATOR_SQL, InMemoryCloudSql, PostgresCloudCoordinator, RedisCloudCoordinator, type RedisLockClient, type SqlExecutor } from "./coord/cloud"
import { LocalSingleCoordinator, OnChainHrwCoordinator, rendezvousRank, shouldClaimAtBlock } from "./coord/onchain-hrw"
import { EvmEventListener, type EvmEventRuleConfig, type EvmTriggerEvent } from "./crosschain/evm-listener"
import { EvmActionRelayer, EvmRelayerError, type EvmAllowlistEntry, type EvmCallRequest, type EvmCallResult } from "./crosschain/evm-relayer"
import { type SignerProvider, fromAccountSigner, toViemAccount } from "./crypto/signer"
import { EndpointCircuitBreaker } from "./delivery/circuit-breaker"
import { DEFAULT_RETRY_SCHEDULE_SEC, DELIVERY_DLQ_SQL, DeliveryQueue, MemoryDeliveryStore, PostgresDeliveryStore } from "./delivery/dlq"
import { safeHttpPost } from "./delivery/http-client"
import { createTelegramHttpHandler, handleTelegramWebhook, verifyTelegramSecret } from "./delivery/telegram-webhook"
import { type ArchiveUploader, runArchiveCold } from "./engine/archive"
import { type ActionExecResult, WorkflowEngine, type WorkflowRunState } from "./engine/dag"
import { MonitorEngine } from "./engine/monitor"
import { WaitpointManager, type WaitpointState } from "./engine/waitpoints"
import { followEvents } from "./feed"
import { PostgresGasTankStore } from "./policy/gas-tank"
import { type AnchorBatchResult, MerkleAnchorBatcher, createSignedReceipt } from "./receipts/signed"
import {
  type MonitorEntity,
  TYPES_V2,
  type WaitpointEntity,
  type WorkflowEntity,
  parseMonitor,
  parseWaitpoint,
  parseWorkflow,
  receiptV2ToCreate,
  waitpointToCreate,
} from "./schema-v2"
import { WEBHOOK_HEADERS, signWebhook } from "./webhook"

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
  TelegramRateLimiter,
  // Cloud Control-Plane API exports
  createCloudApiHandler,
  verifyBearerToken,
  // Wave 4 (v1.0) Cross-chain & KMS runtime exports
  EvmEventListener,
  EvmActionRelayer,
  EvmRelayerError,
}
export type {
  SqlExecutor,
  RedisLockClient,
  StorageAdapter,
  EvmEventRuleConfig,
  EvmTriggerEvent,
  EvmAllowlistEntry,
  EvmCallRequest,
  EvmCallResult,
  AnchorBatchResult,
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
import { type SealKeyProvider, openSealedAny, sealKeyProviderFromWorkerKey } from "./seal"
import { BoundedCache, BoundedSet } from "./storage/lru"
import { openSqliteStorage } from "./storage/sqlite"
import type { StorageAdapter } from "./storage/store"
import { GroupCommitWriter } from "./writer/writer"

export const WORKER_VERSION = "arkiv-triggers/0.4.0"
/** How far back each incremental receipt scan reaches, for receipts written a while after firing (retries). */
const RECEIPT_SCAN_MARGIN = 300n
/** Act on a claim only with at least this much lease left at the deadline (36 s: a 30 s action budget plus the receipt). */
const MIN_LEASE_SECONDS = 36
/** Claim this many blocks ahead of a deadline, so the claim is settled when the block arrives. */
const CLAIM_LEAD_BLOCKS = 8n
/** At most this many rules are fired together in one pass. */
const MAX_BATCH = 50

export type FireInfo = { deadline: bigint; firedAt: bigint; eventId: Hex }

export type ArchiveColdConfig = {
  provider: "ipfs" | "s3" | "arweave"
  bucket?: string
  prefix?: string
  endpoint?: string
  authHeader?: string
  uploader?: ArchiveUploader
}

export type WorkerOptions = {
  /** The worker's own wallet key (optional when `signer` is supplied for KMS/HSM mode). */
  privateKey?: Hex
  /** Remote KMS/HSM SignerProvider (AWS KMS, GCP KMS, Vault Transit, Turnkey). Requires `sealKeyProvider`. */
  signer?: SignerProvider
  /** "any": fire public rules and rules assigned to this worker. "own": only rules assigned to it. */
  mode?: "any" | "own"
  /** Network preset ("mainnet" | "rabdi" | "tiramisu") or full NetworkConfig. */
  network?: NetworkName | NetworkConfig
  /** Enable v2 `trg.workflow`, `trg.monitor`, and `trg.waitpoint` runtime (default true). */
  enableV2?: boolean
  /** Optional HA coordinator (e.g., PostgresCloudCoordinator or RedisCloudCoordinator). */
  coordinator?: Coordinator
  /** Default receipt mode for v2 executions ("onchain" | "signed"). */
  receiptMode?: "onchain" | "signed"
  /** Optional custom MerkleAnchorBatcher for `receiptMode: "signed"`. */
  anchorBatcher?: MerkleAnchorBatcher
  /** Optional allowlisted cross-chain EVM L2 action relayer (`evm.call`). */
  evmRelayer?: EvmActionRelayer
  /** Optional cross-chain EVM L2 event listeners (`evm.event`). */
  evmListeners?: readonly EvmEventListener[]
  /** Optional cold archival provider configuration (`archive.cold`). */
  archiveConfig?: ArchiveColdConfig
  /** Optional durable DeliveryQueue for automatic webhook retry & DLQ capture. */
  deliveryQueue?: DeliveryQueue
  /** Optional proactive Telegram Bot API rate limiter. */
  telegramRateLimiter?: TelegramRateLimiter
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

export type WorkerStats = {
  rules: number
  fired: number
  failed: number
  skipped: number
  denied: number
  lastBlock: bigint
  heartbeat?: Hex
  workflows: number
  monitors: number
  waitpoints: number
  workflowRuns: number
  monitorAlerts: number
  signedReceipts: number
}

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
  /** Flush buffered signed receipts into an on-chain `trg.anchor` Merkle root transaction. */
  flushAnchors: (force?: boolean) => Promise<AnchorBatchResult | undefined>
  /** One pass of the loop, for tests. */
  tick: () => Promise<void>
  stop: () => Promise<void>
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lower = (h: string) => h.toLowerCase()

export async function startWorker(opts: WorkerOptions): Promise<WorkerHandle> {
  if (!opts.privateKey && !opts.signer) {
    throw new Error("startWorker requires either `privateKey` or `signer` (KMS/HSM SignerProvider)")
  }
  if (!opts.privateKey && !opts.sealKeyProvider) {
    throw new Error("`sealKeyProvider` is required when using a remote `signer` without `privateKey`")
  }

  const secretEnvList = [opts.privateKey, opts.telegramToken, opts.accessKey].filter((s): s is string => !!s)
  const logger = createLogger({
    format: opts.logFormat ?? "pretty",
    secrets: secretEnvList,
    sink: opts.log,
  })
  const log = (line: string) => logger.line(line)

  const baseNet = resolveNetwork(opts.network)
  const rpcUrl = opts.rpcUrl ?? baseNet.rpcUrls[0]?.url
  const wsUrl = opts.wsUrl !== undefined ? opts.wsUrl : opts.rpcUrl ? undefined : baseNet.rpcUrls[0]?.wsUrl
  const netConfig: NetworkConfig = {
    ...baseNet,
    rpcUrls: opts.rpcUrl
      ? [{ url: opts.rpcUrl, wsUrl, accessKey: opts.accessKey, weight: 100 }]
      : baseNet.rpcUrls.map((e) => ({ ...e, ...(opts.accessKey ? { accessKey: opts.accessKey } : {}) })),
  }
  const chain = networkToChain(netConfig)
  const metrics = opts.metrics ?? new MetricsRegistry()

  const mode = opts.mode ?? "any"
  const enableV2 = opts.enableV2 !== false
  const account = opts.signer ? toViemAccount(opts.signer) : privateKeyToAccount(opts.privateKey!)
  const signer = opts.signer ?? fromAccountSigner(account)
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
  const sealProvider = opts.sealKeyProvider ?? sealKeyProviderFromWorkerKey(opts.privateKey!)
  const defaultReceiptMode = opts.receiptMode ?? "onchain"
  const anchorBatcher = opts.anchorBatcher ?? (defaultReceiptMode === "signed" ? new MerkleAnchorBatcher(account.address) : undefined)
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
  const workflows = new Map<string, WorkflowEntity>()
  const monitors = new Map<string, MonitorEntity>()
  const waitpoints = new Map<string, WaitpointEntity>()
  const doneCache = new BoundedSet<string>({ maxSize: 50_000, ttlMs: 24 * 3_600_000 })
  const inFlight = new Set<string>()
  const backoff = new BoundedCache<string, bigint>({ maxSize: 20_000, ttlMs: 3_600_000 })
  const targets = new BoundedCache<string, { expiresAt?: bigint; gone: boolean; checkedAt: number }>({
    maxSize: 100_000,
    ttlMs: 2 * 3_600_000,
  })
  let onlineWorkers: Hex[] = [account.address]

  const stats: WorkerStats = {
    rules: 0,
    fired: 0,
    failed: 0,
    skipped: 0,
    denied: 0,
    lastBlock: 0n,
    workflows: 0,
    monitors: 0,
    waitpoints: 0,
    workflowRuns: 0,
    monitorAlerts: 0,
    signedReceipts: 0,
  }
  let rulesDirty = true
  let lastLoad = 0
  const reloadMs = opts.reloadMs ?? 30_000
  let stopped = false
  let isReady = false
  let heartbeatKey: Hex | undefined
  let receiptScanFrom: bigint | undefined
  const abortController = new AbortController()

  const monitorEngine = new MonitorEngine()
  const waitpointManager = new WaitpointManager()
  const wfCtxLookup = new Map<string, WorkflowEntity>()
  const recurringLastEpoch = new Map<string, bigint>()
  const waitingRuns = new BoundedCache<string, { workflow: WorkflowEntity; state: WorkflowRunState; wpState: WaitpointState }>({
    maxSize: 10_000,
    ttlMs: 24 * 3_600_000,
  })
  const tgLimiter = opts.telegramRateLimiter ?? new TelegramRateLimiter()

  const parseWhereEq = (whereStr: string): Expression<any>[] => {
    const out: Expression<any>[] = []
    for (const part of whereStr.split(/\s+AND\s+/i)) {
      const m = part.trim().match(/^([a-z0-9_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([0-9]+))$/i)
      if (!m) continue
      const field = m[1]!.toLowerCase()
      if (m[2] !== undefined || m[3] !== undefined) out.push(eq(field, str(m[2] ?? m[3] ?? "")))
      else if (m[4] !== undefined) out.push(eq(field, u64(BigInt(m[4]))))
    }
    return out
  }

  const v2Coordinator: Coordinator =
    opts.coordinator ??
    (mode === "own"
      ? new LocalSingleCoordinator(account.address)
      : new OnChainHrwCoordinator({
          workerAddress: account.address,
          onlineWorkers: () => onlineWorkers,
          fetchClaimsFor: async (keys) => {
            const want = new Set(keys.map(lower))
            const map = new Map<string, { key: Hex; worker: Hex; createdAt: bigint; expiresAt: bigint }[]>()
            try {
              const found = await all(
                (c) => c.select({ $key: true, $createdAt: true, $expiresAt: true, $attributes: true }).where(eq("type", str(TYPES.claim))),
                parseClaim,
              )
              for (const c of found) {
                const rk = lower(c.rule)
                if (!want.has(rk)) continue
                const list = map.get(rk) ?? []
                list.push({ key: c.key, worker: c.worker, createdAt: c.createdAt, expiresAt: c.expiresAt })
                map.set(rk, list)
              }
            } catch {
              // Empty map allows claim attempt on transient read issue.
            }
            return map
          },
          submitClaim: async (ruleKey, deadline) => writer.submit({ create: claimToCreate(ruleKey, account.address, deadline) }, 2),
        }))

  const actionToPolicyName = (action: string): ActionName => {
    if (action === "arkiv.extend") return "extend"
    if (action === "notify.telegram") return "telegram"
    if (action === "webhook.http" || action === "notify.slack" || action === "notify.discord" || action === "notify.pagerduty") return "webhook"
    return "receipt"
  }

  const resolveMaybeSealed = (val: unknown, wf: WorkflowEntity, field: string): string | undefined => {
    if (typeof val !== "string") return undefined
    if (val.startsWith("sealed:v1:") || val.startsWith("sealed:v2:")) {
      return openSealedAny(val, sealProvider, {
        creator: wf.creator,
        worker: account.address,
        field,
        app: wf.app,
      })
    }
    return val
  }

  const executeV2Action = async (args: {
    stepId: string
    action: string
    destination?: string
    params: Record<string, unknown>
    ctx: Record<string, unknown>
    run: { runId: string; workflowKey: Hex; startedAtBlock: bigint }
    depth: number
  }): Promise<ActionExecResult> => {
    const wf = wfCtxLookup.get(lower(args.run.workflowKey))
    if (!wf) return { ok: false, error: `workflow ${args.run.workflowKey} not loaded` }

    const policyAction = actionToPolicyName(args.action)
    const decision = await policy.canExecute({
      rule: {
        key: wf.key,
        creator: wf.creator,
        owner: wf.owner,
        createdAt: wf.createdAt,
        expiresAt: wf.expiresAt,
        v: 1,
        trigger: { on: "block", fireAt: args.run.startedAtBlock },
        action: policyAction,
        target: args.params.target as Hex | undefined,
        extendDays:
          policyAction === "extend"
            ? typeof args.params.extendDays === "number"
              ? args.params.extendDays
              : Number(args.params.extendDays ?? 1)
            : undefined,
        worker: wf.worker ?? "any",
        repeat: "once",
        retries: 0,
      } as Rule,
      creator: wf.creator,
    })
    if (!decision.allowed) {
      stats.denied++
      metrics.policyDeniedTotal.inc({ code: decision.code, action: policyAction })
      return { ok: false, error: `policy denied (${decision.code}): ${decision.reason}` }
    }

    switch (args.action) {
      case "arkiv.receipt":
        return { ok: true, output: { recorded: true, message: args.params.message ?? "" } }

      case "arkiv.extend": {
        const target = args.params.target as Hex | undefined
        const days = Math.min(
          decision.maxExtendDays ?? opts.maxExtendDays ?? 90,
          Math.max(1, Number(args.params.extendDays ?? 1)),
        )
        if (!target) return { ok: false, error: "arkiv.extend requires params.target" }
        await writer.submit({ extend: { entityKey: target, expiration: ExpirationTime.fromDays(days) } }, 1)
        return { ok: true, output: { target, extendDays: days } }
      }

      case "webhook.http":
      case "notify.slack":
      case "notify.discord":
      case "notify.pagerduty": {
        let url: string | undefined
        try {
          url = resolveMaybeSealed(args.params.url ?? args.destination, wf, "url")
        } catch (e) {
          return { ok: false, error: `cannot open sealed url: ${(e as Error).message}` }
        }
        if (!url) return { ok: false, error: `${args.action} requires params.url` }
        const endpointKey = new URL(url).origin + new URL(url).pathname
        if (!circuitBreaker.canAttempt(endpointKey)) {
          return { ok: false, error: "endpoint circuit breaker is open" }
        }
        const eventId = keccak256(encodePacked(["bytes32", "string"], [wf.key, `${args.run.runId}:${args.stepId}`]))
        const ts = Math.floor(Date.now() / 1000)
        const body = JSON.stringify({
          event: eventId,
          workflow: wf.key,
          runId: args.run.runId,
          stepId: args.stepId,
          action: args.action,
          message: args.params.message,
          worker: account.address,
          firedAt: args.run.startedAtBlock.toString(),
        })
        const signature = await signWebhook(eventId, ts, body, [signer])
        const headers: Record<string, string> = {
          "content-type": "application/json",
          [WEBHOOK_HEADERS.signature]: signature,
          [WEBHOOK_HEADERS.timestamp]: String(ts),
          [WEBHOOK_HEADERS.worker]: account.address,
          [WEBHOOK_HEADERS.rule]: wf.key,
          [WEBHOOK_HEADERS.event]: eventId,
        }
        const enqueueDlq = async (errMsg: string) => {
          if (!opts.deliveryQueue) return
          await opts.deliveryQueue
            .enqueue({
              eventId,
              tenantId: wf.creator.toLowerCase(),
              workflowKey: wf.key,
              destinationUrl: url!,
              body,
              headers,
            })
            .catch(() => {})
          logger.warn(`queued failed webhook for DLQ retry: ${errMsg}`)
        }
        try {
          if (fetchFn === globalThis.fetch) {
            const res = await safeHttpPost(url, { headers, body, timeoutMs: 10_000, allowLocal: opts.allowLocal })
            if (res.ok) {
              circuitBreaker.recordSuccess(endpointKey)
              return { ok: true, output: { status: res.status } }
            }
            circuitBreaker.recordFailure(endpointKey)
            await enqueueDlq(`HTTP ${res.status}`)
            return { ok: false, error: `HTTP ${res.status}` }
          }
          const res = await fetchFn(url, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) })
          await res.body?.cancel().catch(() => {})
          if (res.ok) {
            circuitBreaker.recordSuccess(endpointKey)
            return { ok: true, output: { status: res.status } }
          }
          circuitBreaker.recordFailure(endpointKey)
          await enqueueDlq(`HTTP ${res.status}`)
          return { ok: false, error: `HTTP ${res.status}` }
        } catch (e) {
          const msg = (e as Error).message.slice(0, 200)
          circuitBreaker.recordFailure(endpointKey)
          await enqueueDlq(msg)
          return { ok: false, error: msg }
        }
      }

      case "notify.telegram": {
        if (!opts.telegramToken) return { ok: false, error: "this worker has no Telegram bot token" }
        const outcome = await RUNNERS.telegram({
          rule: {
            key: wf.key,
            creator: wf.creator,
            owner: wf.owner,
            createdAt: wf.createdAt,
            expiresAt: wf.expiresAt,
            v: 1,
            app: wf.app,
            name: wf.name,
            trigger: { on: "block", fireAt: args.run.startedAtBlock },
            action: "telegram",
            chat: typeof args.params.chat === "string" ? args.params.chat : undefined,
            message: typeof args.params.message === "string" ? args.params.message : wf.name,
            worker: wf.worker,
          } as Rule,
          deadline: args.run.startedAtBlock,
          firedAt: args.run.startedAtBlock,
          timeText: await timeText(args.run.startedAtBlock),
          eventId: keccak256(encodePacked(["bytes32", "string"], [wf.key, `${args.run.runId}:${args.stepId}`])),
          account,
          signer,
          workerKey: opts.privateKey,
          sealKeyProvider: sealProvider,
          wallet: { extendEntity: async (p: any) => writer.submit({ extend: p }, 1) },
          telegramToken: opts.telegramToken,
          telegramRateLimiter: tgLimiter,
          allowLocal: opts.allowLocal,
          fetch: fetchFn,
        })
        return outcome.ok
          ? { ok: true, output: outcome.result as Record<string, unknown> }
          : { ok: false, error: outcome.result.error ?? "telegram failed" }
      }

      case "archive.cold": {
        if (!opts.archiveConfig) return { ok: false, error: "no archiveConfig configured on worker" }
        const target = (args.params.target as Hex | undefined) ?? wf.key
        const entity = (args.ctx.trigger as any)?.entity ?? { key: target }
        const archived = await runArchiveCold({
          entityKey: target,
          entity,
          block: args.run.startedAtBlock,
          ...opts.archiveConfig,
          fetchFn,
        })
        return { ok: true, output: archived as unknown as Record<string, unknown> }
      }

      case "evm.call": {
        if (!opts.evmRelayer) return { ok: false, error: "no evmRelayer configured on worker" }
        const res = await opts.evmRelayer.execute({
          chainId: Number(args.params.chainId),
          to: args.params.to as Hex,
          data: args.params.data as Hex,
          valueWei: args.params.valueWei !== undefined ? BigInt(String(args.params.valueWei)) : undefined,
          gasLimit: args.params.gasLimit !== undefined ? BigInt(String(args.params.gasLimit)) : undefined,
          dryRun: !!wf.shadow || !!args.params.dryRun,
        })
        return res.ok
          ? { ok: true, output: { mode: res.mode, txHash: res.txHash, safeTxHash: res.safeTxHash, simulated: res.simulated } }
          : { ok: false, error: res.error ?? "evm.call failed" }
      }

      default:
        return { ok: false, error: `unsupported v2 action "${args.action}"` }
    }
  }

  const workflowEngine = new WorkflowEngine({
    executeAction: executeV2Action,
    waitpoints: waitpointManager,
    blockTimeMs: netConfig.blockTimeMs,
  })

  async function recordV2Receipt(input: {
    workflow: Hex
    ruleCreator: Hex
    runId: string
    stepId: string
    action: string
    status: "ok" | "failed" | "skipped" | "shadow" | "timed_out" | "compensated"
    source: "event" | "poll" | "recovery" | "manual"
    deadline: bigint
    firedAt: bigint
    result: Record<string, unknown>
    reason: string
    receiptMode: "onchain" | "signed"
  }) {
    if (input.receiptMode === "signed" && anchorBatcher) {
      const signed = await createSignedReceipt(
        {
          workflow: input.workflow,
          ruleCreator: input.ruleCreator,
          runId: input.runId,
          stepId: input.stepId,
          action: input.action,
          status: input.status,
          deadline: input.deadline.toString(),
          firedAt: input.firedAt.toString(),
          worker: account.address,
          reason: input.reason,
          result: input.result,
        },
        signer,
      )
      anchorBatcher.add(signed)
      stats.signedReceipts++
      return
    }
    await writer.submit(
      {
        create: receiptV2ToCreate({
          workflow: input.workflow,
          ruleCreator: input.ruleCreator,
          runId: input.runId,
          stepId: input.stepId,
          action: input.action,
          status: input.status,
          source: input.source,
          deadline: input.deadline,
          firedAt: input.firedAt,
          result: input.result,
          reason: input.reason,
        }),
      },
      0,
    )
  }

  async function flushAnchors(force = true): Promise<AnchorBatchResult | undefined> {
    if (!anchorBatcher) return undefined
    const batch = anchorBatcher.flush(force)
    if (!batch) return undefined
    await writer.submit({ create: batch.createParams }, 2)
    return batch
  }

  const ingester = new EventIngester({
    reader,
    network: netConfig,
    storage,
    onDeleted: (entityKey, blk) => {
      rulesDirty = true
      targets.delete(lower(entityKey))
      if (enableV2) {
        monitorEngine.recordEvent({
          event: "EntityDeleted",
          block: blk ?? clock.head,
          entityKey,
          data: { entityKey },
        })
      }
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

  /** Rules/workflows this worker may fire, by its mode and assigned `worker` field. */
  function mayFireWorker(assignedRaw: string): boolean {
    const assigned = lower(assignedRaw)
    if (assigned !== "any" && assigned !== me) return false
    if (mode === "own" && assigned !== me) return false
    return true
  }

  function mayFire(rule: Rule): boolean {
    if (!mayFireWorker(rule.worker)) return false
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

    if (enableV2) {
      try {
        const wfWhere: Expression<any>[] = [eq("type", str(TYPES_V2.workflow))]
        if (opts.app) wfWhere.push(eq("app", str(opts.app)))
        const foundWfs = await all((c) => c.select(FULL).where(and(wfWhere)), parseWorkflow)
        workflows.clear()
        wfCtxLookup.clear()
        for (const w of foundWfs) {
          if (!w.paused && mayFireWorker(w.worker ?? "any")) {
            workflows.set(lower(w.key), w)
            wfCtxLookup.set(lower(w.key), w)
          }
        }
      } catch (e) {
        logger.warn(`v2 workflow load skipped: ${describeError(e, 100)}`)
      }

      try {
        const monWhere: Expression<any>[] = [eq("type", str(TYPES_V2.monitor))]
        if (opts.app) monWhere.push(eq("app", str(opts.app)))
        const foundMons = await all((c) => c.select(FULL).where(and(monWhere)), parseMonitor)
        monitors.clear()
        for (const m of foundMons) {
          if (!m.paused && mayFireWorker(m.worker ?? "any")) monitors.set(lower(m.key), m)
        }
      } catch (e) {
        logger.warn(`v2 monitor load skipped: ${describeError(e, 100)}`)
      }

      try {
        const foundWps = await all((c) => c.select(FULL).where(eq("type", str(TYPES_V2.waitpoint))), parseWaitpoint)
        waitpoints.clear()
        for (const wp of foundWps) {
          if (wp.status === "waiting" && mayFireWorker(wp.worker)) waitpoints.set(lower(wp.key), wp)
        }
      } catch (e) {
        logger.warn(`v2 waitpoint load skipped: ${describeError(e, 100)}`)
      }

      stats.workflows = workflows.size
      stats.monitors = monitors.size
      stats.waitpoints = waitpoints.size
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
      telegramRateLimiter: tgLimiter,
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

    if (enableV2) {
      await runV2Pass(head)
    }
    stats.lastBlock = head
  }

  async function runV2Pass(head: bigint) {
    // 1. Poll optional cross-chain EVM L2 event listeners.
    if (opts.evmListeners?.length) {
      for (const listener of opts.evmListeners) {
        try {
          const evs = await listener.pollOnce()
          for (const ev of evs) {
            monitorEngine.recordEvent({
              event: ev.eventName ?? "EvmLog",
              block: head,
              data: { ...ev.args, chainId: ev.chainId, address: ev.address, txHash: ev.transactionHash },
            })
            for (const [, wf] of workflows) {
              if (wf.trigger.kind !== "evm.event") continue
              if (wf.trigger.chainId !== ev.chainId) continue
              if (wf.trigger.contract.toLowerCase() !== ev.address.toLowerCase()) continue
              const dedupeKey = `${lower(wf.key)}:evm:${ev.transactionHash.toLowerCase()}:${ev.logIndex}`
              if (isDone(dedupeKey) || inFlight.has(dedupeKey)) continue
              inFlight.add(dedupeKey)
              try {
                const run = await workflowEngine.execute(wf, wf.key, { evm: ev }, { currentBlock: head, shadow: wf.shadow, worker: wf.worker })
                stats.workflowRuns++
                const receiptStatus = wf.shadow ? "shadow" : run.status === "failed" ? "failed" : run.status === "waiting" ? "skipped" : "ok"
                await recordV2Receipt({
                  workflow: wf.key,
                  ruleCreator: wf.creator,
                  runId: run.runId,
                  stepId: run.currentStepId ?? wf.entryStepId,
                  action: "workflow",
                  status: receiptStatus,
                  source: "event",
                  deadline: head,
                  firedAt: head,
                  result: { steps: run.history.length, status: run.status },
                  reason: `evm.event ${ev.eventName ?? ev.chainSlug}`,
                  receiptMode: wf.receiptMode ?? defaultReceiptMode,
                })
                markDone(dedupeKey, head)
              } finally {
                inFlight.delete(dedupeKey)
              }
            }
          }
        } catch (e) {
          logger.warn(`evm listener ${listener.chain.slug}: ${describeError(e, 120)}`)
        }
      }
    }

    // 2. Dispatch due v2 workflows (`schedule.block`, `schedule.recurring`, `entity.expiring`, `collection.expiring`).
    const wfDue: { wf: WorkflowEntity; deadline: bigint; dedupeKey: string; triggerCtx: Record<string, unknown> }[] = []
    for (const [k, wf] of workflows) {
      if (wf.trigger.kind === "schedule.block") {
        if (isDone(k) || inFlight.has(k)) continue
        const deadline = BigInt(wf.trigger.fireAt) - BigInt(wf.trigger.offsetBlocks ?? "0")
        if (deadline <= head) {
          wfDue.push({ wf, deadline, dedupeKey: k, triggerCtx: { block: head.toString(), deadline: deadline.toString(), trigger: wf.trigger } })
        }
      } else if (wf.trigger.kind === "schedule.recurring") {
        const every = BigInt(Math.max(1, wf.trigger.everyBlocks))
        const epoch = head / every
        const prev = recurringLastEpoch.get(k)
        const dedupeKey = `${k}:rec:${epoch}`
        if ((prev === undefined || epoch > prev) && !isDone(dedupeKey) && !inFlight.has(dedupeKey)) {
          recurringLastEpoch.set(k, epoch)
          wfDue.push({ wf, deadline: head, dedupeKey, triggerCtx: { block: head.toString(), epoch: epoch.toString(), trigger: wf.trigger } })
        }
      } else if (wf.trigger.kind === "entity.expiring") {
        if (isDone(k) || inFlight.has(k)) continue
        const t = await targetState(wf.trigger.target, false, head)
        const deadline = t.expiresAt !== undefined ? t.expiresAt - BigInt(wf.trigger.offsetBlocks ?? "0") : t.gone ? head : undefined
        if (deadline !== undefined && deadline <= head) {
          wfDue.push({ wf, deadline, dedupeKey: k, triggerCtx: { block: head.toString(), deadline: deadline.toString(), entity: { key: wf.trigger.target, expiresAt: t.expiresAt?.toString() }, trigger: wf.trigger } })
        }
      } else if (wf.trigger.kind === "collection.expiring") {
        const whereExprs = parseWhereEq(wf.trigger.where)
        if (!whereExprs.length) continue
        try {
          const matched = await all(
            (c) => c.select(FULL).where(and(whereExprs)),
            (e: any) => ({
              key: (e.$key ?? e.key) as Hex | undefined,
              expiresAt: (e.$expiresAt ?? e.expiresAt) as bigint | undefined,
              creator: (e.$creator ?? e.creator) as Hex | undefined,
              attributes: e.$attributes ?? e.attributes ?? {},
            }),
          )
          const lead = BigInt(Math.max(0, wf.trigger.leadBlocks))
          for (const ent of matched) {
            if (!ent.key || ent.expiresAt === undefined) continue
            const remaining = ent.expiresAt > head ? ent.expiresAt - head : 0n
            if (remaining > lead) continue
            const dedupeKey = `${k}:ent:${lower(ent.key)}:${ent.expiresAt}`
            if (isDone(dedupeKey) || inFlight.has(dedupeKey)) continue
            wfDue.push({
              wf,
              deadline: ent.expiresAt > lead ? ent.expiresAt - lead : head,
              dedupeKey,
              triggerCtx: {
                block: head.toString(),
                entity: { key: ent.key, creator: ent.creator, expiresAt: ent.expiresAt.toString(), remainingBlocks: remaining.toString() },
                trigger: wf.trigger,
              },
            })
          }
        } catch (e) {
          logger.warn(`collection.expiring ${wf.slug}: ${describeError(e, 100)}`)
        }
      }
    }

    const wfBatch = selectFairBatch(wfDue, (d) => d.wf.creator, MAX_BATCH)
    for (const { wf, deadline, dedupeKey, triggerCtx } of wfBatch) {
      let lease: import("./coord/interface").Lease | undefined
      if (opts.enableV2 !== false) {
        const leases = await v2Coordinator.acquire([{ key: wf.key, creator: wf.creator, deadline }], head)
        if (!leases.length) continue
        lease = leases[0]!
      }
      inFlight.add(dedupeKey)
      try {
        const run = await workflowEngine.execute(
          wf,
          wf.key,
          triggerCtx,
          { currentBlock: head, shadow: wf.shadow, worker: wf.worker },
        )
        stats.workflowRuns++
        if (run.status === "waiting" && run.waitpoint) {
          waitingRuns.set(run.runId, { workflow: wf, state: run, wpState: run.waitpoint })
          await writer.submit(
            {
              create: waitpointToCreate({
                runId: run.runId,
                workflow: wf.key,
                stepId: run.waitpoint.stepId,
                kind: run.waitpoint.kind,
                target: run.waitpoint.target,
                worker: wf.worker ?? "any",
                timeoutBlock: run.waitpoint.expiresAt,
                data: { onMatch: run.waitpoint.onMatch, onTimeout: run.waitpoint.onTimeout },
              }),
            },
            1,
          )
        }
        const status = wf.shadow ? "shadow" : run.status === "failed" ? "failed" : run.status === "compensated" ? "compensated" : "ok"
        await recordV2Receipt({
          workflow: wf.key,
          ruleCreator: wf.creator,
          runId: run.runId,
          stepId: run.currentStepId ?? wf.entryStepId,
          action: "workflow",
          status,
          source: "event",
          deadline,
          firedAt: head,
          result: { status: run.status, steps: run.history.length },
          reason: `workflow ${wf.slug}`,
          receiptMode: wf.receiptMode ?? defaultReceiptMode,
        })
        markDone(dedupeKey, head)
        if (status === "ok" || status === "shadow") stats.fired++
        else stats.failed++
      } catch (e) {
        stats.failed++
        logger.warn(`workflow ${wf.slug}: ${describeError(e, 140)}`)
      } finally {
        inFlight.delete(dedupeKey)
        if (lease) await v2Coordinator.release(lease).catch(() => {})
      }
    }

    // 3. Evaluate active v2 monitors (`monitor.anomaly`, `monitor.heartbeat`, `monitor.wallet`).
    for (const [, m] of monitors) {
      let hits: ReturnType<MonitorEngine["evaluateWallet"]> = []
      if (m.watch.kind === "monitor.anomaly") {
        const h = monitorEngine.evaluateAnomaly(m, head)
        if (h) hits = [h]
      } else if (m.watch.kind === "monitor.heartbeat") {
        const h = monitorEngine.evaluateHeartbeat(m, head)
        if (h) hits = [h]
      } else if (m.watch.kind === "monitor.wallet") {
        try {
          const balances: Record<string, bigint> = {}
          for (const addr of m.watch.addresses) {
            balances[addr.toLowerCase()] = await reader.getBalance({ address: addr })
          }
          hits = monitorEngine.evaluateWallet(m, balances, head)
        } catch (e) {
          logger.warn(`monitor.wallet ${m.slug}: ${describeError(e, 100)}`)
        }
      }
      for (const hit of hits) {
        stats.monitorAlerts++
        await recordV2Receipt({
          workflow: m.key,
          ruleCreator: m.creator,
          runId: `mon-${m.slug}-${head}`,
          stepId: "monitor",
          action: m.watch.kind,
          status: m.shadow ? "shadow" : "ok",
          source: "poll",
          deadline: head,
          firedAt: head,
          result: { severity: hit.severity, summary: hit.summary, ...hit.data },
          reason: hit.summary,
          receiptMode: defaultReceiptMode,
        })
      }
    }

    // 4. Evaluate in-memory live waitpoints & resume paused DAG runs on match/timeout.
    waitingRuns.sweep()
    for (const [runId, entry] of waitingRuns.entries()) {
      const resolution = await waitpointManager.evaluate(entry.wpState, {
        currentBlock: head,
        getEntity: async (targetKey) => {
          try {
            const e = await reader.getEntity(targetKey)
            const attrs = e.$attributes ?? e.attributes ?? {}
            const flat: Record<string, unknown> = {}
            for (const [ak, av] of Object.entries(attrs as Record<string, any>)) {
              flat[ak] = av?.value ?? av
            }
            return { key: e.$key ?? e.key ?? targetKey, entity: flat, ...flat }
          } catch {
            return undefined
          }
        },
      })
      if (resolution.status === "waiting") continue
      waitingRuns.delete(runId)
      try {
        const resumed = await workflowEngine.resume(
          entry.workflow,
          entry.state,
          resolution,
          head,
          entry.workflow.worker ?? "any",
        )
        stats.workflowRuns++
        await recordV2Receipt({
          workflow: entry.workflow.key,
          ruleCreator: entry.workflow.creator,
          runId: resumed.runId,
          stepId: entry.wpState.stepId,
          action: `wait.${entry.wpState.kind}`,
          status: resolution.status === "timed_out" ? "timed_out" : resumed.status === "failed" ? "failed" : entry.workflow.shadow ? "shadow" : "ok",
          source: "event",
          deadline: entry.wpState.expiresAt,
          firedAt: head,
          result: { status: resumed.status, resolution: resolution.status, steps: resumed.history.length },
          reason: resolution.status === "matched" ? "waitpoint matched & resumed" : "waitpoint timed out & routed",
          receiptMode: entry.workflow.receiptMode ?? defaultReceiptMode,
        })
      } catch (e) {
        logger.warn(`waitpoint resume ${runId}: ${describeError(e, 120)}`)
      }
    }

    // 4b. Mark orphaned on-chain waitpoints whose TTL has elapsed.
    for (const [wk, wp] of waitpoints) {
      if (isDone(wk)) continue
      if (head >= wp.expiresAt) {
        waitpoints.delete(wk)
        markDone(wk, head)
        await recordV2Receipt({
          workflow: wp.workflow,
          ruleCreator: wp.creator,
          runId: wp.runId,
          stepId: wp.stepId,
          action: `wait.${wp.kind}`,
          status: "timed_out",
          source: "poll",
          deadline: wp.expiresAt,
          firedAt: head,
          result: { waitpoint: wp.key },
          reason: "waitpoint TTL expired",
          receiptMode: defaultReceiptMode,
        })
      }
    }

    // 4c. Process due DLQ/retry deliveries if DeliveryQueue is enabled.
    if (opts.deliveryQueue) {
      await opts.deliveryQueue
        .processDue(async (rec) => {
          try {
            if (fetchFn === globalThis.fetch) {
              const r = await safeHttpPost(rec.destinationUrl, { headers: rec.headers, body: rec.body, timeoutMs: 10_000, allowLocal: opts.allowLocal })
              return { ok: r.ok, statusCode: r.status, retryAfterHeader: Array.isArray(r.headers["retry-after"]) ? r.headers["retry-after"][0] : r.headers["retry-after"] }
            }
            const r = await fetchFn(rec.destinationUrl, { method: "POST", headers: rec.headers, body: rec.body, signal: AbortSignal.timeout(10_000) })
            await r.body?.cancel().catch(() => {})
            return { ok: r.ok, statusCode: r.status, retryAfterHeader: r.headers.get("retry-after") }
          } catch (e) {
            return { ok: false, error: (e as Error).message, timedOut: true }
          }
        })
        .catch(() => {})
    }

    // 5. Auto-flush hourly Merkle root anchor when ready.
    if (anchorBatcher?.shouldFlush()) {
      await flushAnchors(true).catch((e) => logger.warn(`anchor flush: ${describeError(e, 120)}`))
    }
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
    flushAnchors,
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
      if (anchorBatcher?.pendingCount) {
        await flushAnchors(true).catch(() => {})
      }
      await writer.flush()
      if (!opts.storage) storage.close()
    },
  }
}
