'use client'

// All Arkiv SDK use for Canary. Runs in the browser only (every importer is a client component).

import { createPublicClient, createWalletClient, ExpirationTime, str } from '@arkiv-network/sdk'
import { tiramisu } from '@arkiv-network/sdk/chains'
import {
  createTriggers,
  DEFAULT_RPC_URL,
  toDate,
  type AuditTrail,
  type BlockClock,
  type RuleStatus,
  type RuleWithStatus,
} from 'arkiv-triggers'
import { custom, http, type Hex } from 'viem'

export const APP = 'canary'
export const CANARY_TYPE = 'canary.v1'
export const EXPLORER = 'https://tiramisu.explorer.arkiv.network'
export const BLOCK_SECONDS = 2
const CHAIN_ID_HEX = '0x7614d1'

/** The injected wallet (window.ethereum). Only the one method we use is typed. */
export type Eth = { request: (args: { method: string; params?: unknown[] }) => Promise<any> }

/** Check-in periods. `lifetime` is built fresh on each call, as ExpirationTime values are. */
export const PERIODS = [
  { id: '3m', label: '3 MIN (DEMO)', seconds: 180, lifetime: () => ExpirationTime.fromMinutes(3) },
  { id: '1d', label: '1 DAY', seconds: 86_400, lifetime: () => ExpirationTime.fromDays(1) },
  { id: '7d', label: '7 DAYS', seconds: 604_800, lifetime: () => ExpirationTime.fromDays(7) },
  { id: '30d', label: '30 DAYS', seconds: 2_592_000, lifetime: () => ExpirationTime.fromDays(30) },
] as const

export type Period = (typeof PERIODS)[number]
export const periodById = (id: string): Period => PERIODS.find((p) => p.id === id) ?? PERIODS[0]

export type CanaryState = 'ALIVE' | 'LAPSED' | 'DEAD' | 'FAILED'

/** A canary as the UI shows it. Every number is a string, so it is safe for state and React keys. */
export type CanaryRow = {
  key: string // the rule's key: what a public checker pastes
  target: string // the canary entity's key
  statement: string
  creator: string
  state: CanaryState
  deadline?: string // block the canary lapses at (the target's expiry)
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

export function toRow(r: RuleWithStatus): CanaryRow {
  const last = r.receipts.find((x) => x.status === 'ok' || x.status === 'skipped') ?? r.receipts[0]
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
  const last = t.receipts.find((x) => x.status === 'ok' || x.status === 'skipped') ?? t.receipts[0]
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

let reader: ReturnType<typeof createTriggers> | undefined

/** Read-only SDK client on the anonymous quota. Needs no wallet. */
export function readTriggers() {
  if (!reader) {
    const publicClient = createPublicClient({ chain: tiramisu, transport: http(DEFAULT_RPC_URL, { retryCount: 0 }) })
    reader = createTriggers({ publicClient, app: APP })
  }
  return reader
}

export async function connectWallet(): Promise<{ eth: Eth; address: Hex }> {
  const eth = (window as unknown as { ethereum?: Eth }).ethereum
  if (!eth) throw new Error('No wallet found. Install MetaMask or another injected wallet.')
  const [address] = (await eth.request({ method: 'eth_requestAccounts' })) as Hex[]
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_ID_HEX }] })
  } catch (e: any) {
    if (e?.code !== 4902) throw e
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

function writerFor(eth: Eth, address: Hex) {
  const publicClient = createPublicClient({ chain: tiramisu, transport: http(DEFAULT_RPC_URL, { retryCount: 0 }) })
  const wallet = createWalletClient({ chain: tiramisu, transport: custom(eth as any), account: address })
  const t = createTriggers({ wallet: wallet as any, publicClient, app: APP })
  return { wallet, t }
}

/** One write queue for the whole page: parallel writes from one wallet collide on nonces. */
let queue: Promise<unknown> = Promise.resolve()
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job)
  queue = run.catch(() => undefined)
  return run
}

/**
 * Creates the canary entity (its public statement is the payload), then the rule that fires when it
 * lapses. The canary is NOT created with permissionlessExtension: anyone could then extend it, and a
 * coercer could keep a silenced publisher's canary alive. Only the owning wallet can check in.
 */
export function createCanary(
  eth: Eth,
  address: Hex,
  input: { statement: string; period: Period; action: 'receipt' | 'webhook'; url?: string },
): Promise<{ target: Hex; rule: Hex; warnings: string[] }> {
  return enqueue(async () => {
    const { wallet, t } = writerFor(eth, address)
    const { entityKey } = await wallet.createEntity({
      payload: new TextEncoder().encode(input.statement),
      contentType: 'text/plain',
      attributes: { type: str(CANARY_TYPE), app: str(APP) },
      expires: input.period.lifetime(),
    })
    try {
      const rule = await t.createRule({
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
      throw new Error(`canary ${entityKey} was created, but its rule failed: ${messageOf(e)}`)
    }
  })
}

/** Check-in: sets the canary's expiry to `period` from now (it is a new expiry, not an addition). */
export function checkInCanary(eth: Eth, address: Hex, target: Hex, period: Period): Promise<Hex> {
  return enqueue(async () => {
    const { wallet } = writerFor(eth, address)
    const { txHash } = await wallet.extendEntity({ entityKey: target, expires: period.lifetime() })
    return txHash
  })
}

export function messageOf(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  return raw.split('\n')[0]
}

export const shortKey = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}...${h.slice(-4)}` : h)

export const isHexKey = (s: string) => /^0x[0-9a-fA-F]{64}$/.test(s)

/** Whole-second countdown, as HH:MM:SS, with days in front when there are more than 24 hours. */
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

export type { BlockClock }
