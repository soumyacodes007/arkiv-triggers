'use client'

// Every Arkiv SDK and viem call in Canary. Runs in the browser only: all importers are client components,
// and the clients are created lazily (inside effects and handlers), never while the server renders.

import { createPublicClient, createWalletClient, ExpirationTime, str, type WalletArkivClient } from '@arkiv-network/sdk'
import { tiramisu } from '@arkiv-network/sdk/chains'
import {
  createTriggers,
  DEFAULT_RPC_URL,
  toDate,
  type AuditTrail,
  type BlockClock,
  type RuleStatus,
  type RuleWithStatus,
  type TriggersOptions,
} from 'arkiv-triggers'
import { custom, fallback, formatEther, http, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

export const APP = 'canary'
export const CANARY_TYPE = 'canary.v1'
export const EXPLORER = 'https://tiramisu.explorer.arkiv.network'
export const FAUCET = 'https://hub.arkiv.network/faucet'
export const BLOCK_SECONDS = 2
/** A rule entity lives this long past the deadline it was created with (the SDK's ruleGraceDays). */
export const RULE_GRACE_SECONDS = 7 * 86_400
const CHAIN_ID_HEX = '0x7614d1'
const SESSION_KEY = 'canary.session.v1'

/** The injected wallet (window.ethereum). Only the methods we use are typed. */
export type Eth = { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> }

/** Check-in periods. `lifetime()` builds a fresh ExpirationTime each time, as the SDK expects. */
export const PERIODS = [
  { id: '3m', label: '3 MIN (DEMO)', seconds: 180, lifetime: () => ExpirationTime.fromMinutes(3) },
  { id: '1d', label: '1 DAY', seconds: 86_400, lifetime: () => ExpirationTime.fromDays(1) },
  { id: '7d', label: '7 DAYS', seconds: 604_800, lifetime: () => ExpirationTime.fromDays(7) },
  { id: '30d', label: '30 DAYS', seconds: 2_592_000, lifetime: () => ExpirationTime.fromDays(30) },
] as const

export type Period = (typeof PERIODS)[number]
export const periodById = (id: string): Period => PERIODS.find((p) => p.id === id) ?? PERIODS[0]

export type CanaryState = 'ALIVE' | 'LAPSED' | 'DEAD' | 'FAILED'

/** A canary as the UI shows it. Numbers are strings, so they are safe in state and as React keys. */
export type CanaryRow = {
  key: string // the rule's key: what a public checker pastes
  target: string // the canary entity's key
  statement: string
  creator: string
  state: CanaryState
  deadline?: string // block the canary lapses at (its expiry)
  firedAt?: string // block the rule fired at, once a receipt exists
  worker?: string // the worker that wrote the receipt
  reason?: string
}

/** Rule status plus whether the canary is still on Arkiv: a rule can be active after its canary lapsed. */
export function stateOf(status: RuleStatus, hasDeadline: boolean): CanaryState {
  if (status === 'fired') return 'DEAD'
  if (status === 'failed') return 'FAILED'
  return hasDeadline ? 'ALIVE' : 'LAPSED'
}

function lastReceipt(receipts: AuditTrail['receipts']) {
  return receipts.find((x) => x.status === 'ok' || x.status === 'skipped') ?? receipts[0]
}

export function toRow(r: RuleWithStatus): CanaryRow {
  const last = lastReceipt(r.receipts)
  return {
    key: r.key,
    target: r.trigger.on === 'expire' ? r.trigger.target : '',
    statement: r.name ?? '',
    creator: r.creator,
    state: stateOf(r.status, r.deadline !== undefined),
    deadline: r.deadline?.toString(),
    firedAt: last?.firedAt.toString(),
    worker: last?.worker,
    reason: last?.reason,
  }
}

export function trailToRow(key: string, t: AuditTrail): CanaryRow {
  const last = lastReceipt(t.receipts)
  return {
    key,
    target: t.rule.trigger.on === 'expire' ? t.rule.trigger.target : '',
    statement: t.rule.name ?? '',
    creator: t.rule.creator,
    state: stateOf(t.status, t.deadline !== undefined),
    deadline: t.deadline?.toString(),
    firedAt: last?.firedAt.toString(),
    worker: last?.worker,
    reason: last?.reason,
  }
}

// ---------- Read path: direct RPC first, then our own relay (/api/arkiv) if the direct one fails ----------

function readTransport() {
  return fallback(
    [http(DEFAULT_RPC_URL, { retryCount: 0 }), http(`${window.location.origin}/api/arkiv`, { retryCount: 0 })],
    { retryCount: 0 },
  )
}

let publicClient: ReturnType<typeof createPublicClient> | undefined
/** The shared read client (anonymous quota, relay as fallback). Needs no wallet. */
export function readClient() {
  publicClient ??= createPublicClient({ chain: tiramisu, transport: readTransport() })
  return publicClient
}

let readOnly: ReturnType<typeof createTriggers> | undefined
export function readTriggers() {
  readOnly ??= createTriggers({ publicClient: readClient(), app: APP })
  return readOnly
}

export async function glmBalance(address: Hex): Promise<string> {
  const wei = await readClient().getBalance({ address })
  return Number(formatEther(wei)).toLocaleString('en-US', { maximumFractionDigits: 4 })
}

// ---------- Owners: who signs ----------

/** A signer that can write. `kind` says where its key lives: in MetaMask, or in this browser (session). */
export type Owner = { address: Hex; kind: 'injected' | 'session'; wallet: WalletArkivClient }

export function ownerFromInjected(eth: Eth, address: Hex): Owner {
  const wallet = createWalletClient({
    chain: tiramisu,
    transport: custom(eth as unknown as Parameters<typeof custom>[0]),
    account: address,
  })
  return { address, kind: 'injected', wallet: wallet as unknown as WalletArkivClient }
}

export function ownerFromSession(pk: Hex): Owner {
  const account = privateKeyToAccount(pk)
  const wallet = createWalletClient({ chain: tiramisu, transport: http(DEFAULT_RPC_URL), account })
  return { address: account.address, kind: 'session', wallet: wallet as unknown as WalletArkivClient }
}

export async function connectWallet(): Promise<{ eth: Eth; address: Hex }> {
  const eth = (window as unknown as { ethereum?: Eth }).ethereum
  if (!eth) throw new Error('No wallet found. Install MetaMask, or use a session wallet instead.')
  const [address] = (await eth.request({ method: 'eth_requestAccounts' })) as Hex[]
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_ID_HEX }] })
  } catch (e: unknown) {
    if ((e as { code?: unknown } | null)?.code !== 4902) throw e
    await eth.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: CHAIN_ID_HEX,
          chainName: 'Arkiv Tiramisu',
          nativeCurrency: { name: 'GLM', symbol: 'GLM', decimals: 18 },
          rpcUrls: [DEFAULT_RPC_URL],
          blockExplorerUrls: [EXPLORER],
        },
      ],
    })
  }
  return { eth, address }
}

/** The session key lives in this browser's localStorage. It is a testnet key; never reuse it for real funds. */
export function readSessionKey(): Hex | undefined {
  try {
    const v = window.localStorage.getItem(SESSION_KEY)
    return v && /^0x[0-9a-fA-F]{64}$/.test(v) ? (v as Hex) : undefined
  } catch {
    return undefined
  }
}

export function createSessionKey(): Hex {
  const pk = generatePrivateKey()
  try {
    window.localStorage.setItem(SESSION_KEY, pk)
  } catch {
    throw new Error('This browser blocks storage, so a session wallet cannot be kept. Use MetaMask instead.')
  }
  return pk
}

export function forgetSessionKey(): void {
  try {
    window.localStorage.removeItem(SESSION_KEY)
  } catch {
    /* nothing stored, or storage blocked: nothing to forget */
  }
}

function writerTriggers(owner: Owner) {
  return createTriggers({
    wallet: owner.wallet as unknown as NonNullable<TriggersOptions['wallet']>,
    publicClient: readClient(),
    app: APP,
  })
}

// ---------- Writes: one queue per page, because parallel writes from one wallet collide on nonces ----------

let queue: Promise<unknown> = Promise.resolve()
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job)
  queue = run.catch(() => undefined)
  return run
}

/**
 * Creates the canary entity (its public statement is the payload), then the rule that fires when it lapses.
 * The canary is NOT created with permissionlessExtension: anyone could then extend it, and a coercer could keep
 * a silenced publisher's canary alive. Only the owning wallet can check in.
 */
export function createCanary(
  owner: Owner,
  input: { statement: string; period: Period; action: 'receipt' | 'webhook'; url?: string },
): Promise<{ target: Hex; rule: Hex; warnings: string[] }> {
  return enqueue(async () => {
    const { entityKey } = await owner.wallet.createEntity({
      payload: new TextEncoder().encode(input.statement),
      contentType: 'text/plain',
      attributes: { type: str(CANARY_TYPE), app: str(APP) },
      expires: input.period.lifetime(),
    })
    try {
      const rule = await writerTriggers(owner).createRule({
        name: input.statement.slice(0, 200),
        trigger: { on: 'expire', target: entityKey },
        action: input.action,
        url: input.action === 'webhook' ? input.url : undefined,
        message: input.action === 'webhook' ? 'Canary {entity} lapsed at {time}: no check-in.' : undefined,
        worker: 'any',
        retries: 3,
      })
      return { target: entityKey, rule: rule.key, warnings: rule.warnings }
    } catch (e) {
      throw new Error(`The canary was created (${shortKey(entityKey)}), but its rule failed: ${messageOf(e)}`)
    }
  })
}

/**
 * Check-in, in one transaction. The canary's expiry becomes `period` from now. The rule entity is extended too,
 * to the new expiry plus the grace period, because a rule otherwise expires 7 days after the deadline it was
 * created with and would outlive nothing. The rule is only extended when it really needs to move later:
 * the engine rejects an extension that does not move an expiry later.
 */
export function checkInCanary(
  owner: Owner,
  input: { target: Hex; rule: Hex; period: Period },
): Promise<{ txHash: Hex; ruleExtended: boolean }> {
  return enqueue(async () => {
    const t = readTriggers()
    const [clock, ruleEntity] = await Promise.all([t.clock(), t.reader.getEntity(input.rule)])
    const blockSeconds = clock.blockSeconds ?? BLOCK_SECONDS
    const ruleRemaining = Number(BigInt(ruleEntity.expiresAt) - clock.block) * blockSeconds
    const ruleTarget = input.period.seconds + RULE_GRACE_SECONDS
    const ruleExtended = ruleTarget - ruleRemaining >= 60
    const extensions: { entityKey: Hex; expires: ReturnType<typeof ExpirationTime.fromSeconds> }[] = [
      { entityKey: input.target, expires: input.period.lifetime() },
    ]
    if (ruleExtended) extensions.push({ entityKey: input.rule, expires: ExpirationTime.fromSeconds(ruleTarget) })
    const { txHash } = await owner.wallet.executeBatch({ extensions })
    return { txHash, ruleExtended }
  })
}

/**
 * Retire: deletes the rule (so it can never fire) and, while the canary is still alive, the canary too.
 * The deletions are public transactions: retiring is visible to everyone.
 */
export function retireCanary(owner: Owner, input: { rule: Hex; target?: Hex }): Promise<Hex> {
  return enqueue(async () => {
    const deletes = input.target ? [{ entityKey: input.rule }, { entityKey: input.target }] : [{ entityKey: input.rule }]
    const { txHash } = await owner.wallet.executeBatch({ deletes })
    return txHash
  })
}

// ---------- Plain-language errors and formatting ----------

export function messageOf(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  return raw.split('\n')[0]
}

/** Turns an SDK, viem or wallet error into one sentence a publisher can act on. */
export function friendly(e: unknown): string {
  const raw = messageOf(e)
  const low = raw.toLowerCase()
  const code = (e as { code?: unknown } | null)?.code
  if (code === 4001 || code === 'ACTION_REJECTED' || low.includes('user rejected') || low.includes('user denied')) {
    return 'The wallet request was rejected. Nothing was sent.'
  }
  if (low.includes('insufficient funds') || low.includes('exceeds balance') || low.includes('insufficient balance')) {
    return 'This wallet has no GLM for gas. Get test GLM from the faucet, then try again.'
  }
  if (low.includes('429') || low.includes('rate limit') || low.includes('too many requests') || low.includes('quota')) {
    return 'The network is rate-limited right now. Wait a minute, then try again.'
  }
  if (low.includes('was not found') || low.includes('noentityfound') || low.includes('no entity found')) {
    return 'That canary is gone from Arkiv: it has lapsed, or it was retired.'
  }
  if (low.includes('failed to fetch') || low.includes('networkerror') || low.includes('network request failed')) {
    return 'Could not reach the Arkiv network. Check your connection and try again.'
  }
  if (low.includes('extend') && (low.includes('later') || low.includes('expir'))) {
    return 'That check-in would not move the expiry later. Pick a period longer than the time left.'
  }
  return raw
}

export const shortKey = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-4)}` : h)

export const isHexKey = (s: string) => /^0x[0-9a-fA-F]{64}$/.test(s)

/** Whole seconds as HH:MM:SS, with "Nd" in front past 24 hours. */
export function fmtLeft(totalSeconds: number): string {
  if (totalSeconds <= 0) return '00:00:00'
  const s = Math.floor(totalSeconds)
  const d = Math.floor(s / 86_400)
  const h = Math.floor((s % 86_400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const hms = [h, m, sec].map((n) => String(n).padStart(2, '0')).join(':')
  return d > 0 ? `${d}d ${hms}` : hms
}

export const fmtBlock = (b: string | number | bigint) => Number(b).toLocaleString('en-US')

export function fmtBlockDate(block: string, clock: BlockClock): string {
  return toDate(BigInt(block), clock).toLocaleString()
}

/** Seconds left until a block, from the current block estimate. Negative once it has passed. */
export function secondsUntil(block: string, now: bigint, blockSeconds: number): number {
  return Number(BigInt(block) - now) * blockSeconds
}

export type { BlockClock }
