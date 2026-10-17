// Shared SDK setup. Everything here runs in the browser (client components only).
import { createPublicClient, createWalletClient } from "@arkiv-network/sdk"
import { tiramisu } from "@arkiv-network/sdk/chains"
import { createTriggers, DEFAULT_RPC_URL, validateRule, ruleWarnings, type RuleInput } from "arkiv-triggers"
import { custom, fallback, http, type Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import type { Eip1193 } from "@/lib/wallet"

/** Written as the `app` attribute on every rule, so the table shows only this app's jobs. */
export const APP = "cron-hooks"

export const DIRECT_RPC = DEFAULT_RPC_URL

/**
 * Reads go to Arkiv directly first, on the anonymous quota. Only if that call fails (for example when
 * Arkiv rate-limits this browser) does the app retry through its own relay, which holds the access key.
 */
export function browserTransport() {
  if (typeof window === "undefined") return http(DIRECT_RPC, { retryCount: 0 })
  return fallback([http(DIRECT_RPC, { retryCount: 0 }), http(`${window.location.origin}/api/arkiv`, { retryCount: 0 })], {
    retryCount: 0,
  })
}

export function arkivPublicClient() {
  return createPublicClient({ chain: tiramisu, transport: browserTransport() })
}

/** Read-only client: lists rules, receipts and workers. No wallet needed. */
export function readTriggers() {
  return createTriggers({ publicClient: arkivPublicClient(), app: APP })
}

/** Writes for a MetaMask (injected) account. */
export function triggersForInjected(eth: Eip1193, address: Hex) {
  const wallet = createWalletClient({ chain: tiramisu, transport: custom(eth), account: address })
  return createTriggers({ wallet, publicClient: arkivPublicClient(), app: APP })
}

/** Writes for the session wallet: a key held by this browser. Testnet only. */
export function triggersForSessionKey(key: Hex) {
  const wallet = createWalletClient({
    chain: tiramisu,
    transport: http(DIRECT_RPC, { retryCount: 0 }),
    account: privateKeyToAccount(key),
  })
  return createTriggers({ wallet, publicClient: arkivPublicClient(), app: APP })
}

export type Writer = ReturnType<typeof triggersForInjected>

// One write queue per wallet: parallel writes from one wallet collide on nonces (see AGENTS.md).
const queues = new Map<string, Promise<unknown>>()
export function withWriteQueue<T>(address: string, job: () => Promise<T>): Promise<T> {
  const key = address.toLowerCase()
  const run = (queues.get(key) ?? Promise.resolve()).then(job, job)
  queues.set(
    key,
    run.catch(() => undefined),
  )
  return run
}

/**
 * Checks a webhook rule the way the SDK will, before anything is signed.
 * `errors` block submission; `warnings` are shown but do not block.
 * The trigger is a placeholder: the real block is computed only on submit.
 */
export function checkRule(input: Omit<RuleInput, "trigger">): { errors: string[]; warnings: string[] } {
  const full: RuleInput = { ...input, trigger: { on: "block", fireAt: BigInt(1) } }
  const warnings = ruleWarnings(full)
  try {
    validateRule(full)
    return { errors: [], warnings }
  } catch (e) {
    return { errors: [e instanceof Error ? e.message : String(e)], warnings }
  }
}

/** Formats a Date for a `datetime-local` input, in the user's local time. */
export function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Shortens a 0x address for display. The full value stays in the copy buttons. */
export function shortHex(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`
}

export function explorerAddress(address: string): string {
  return `https://tiramisu.explorer.arkiv.network/address/${address}`
}

export const FAUCET_URL = "https://hub.arkiv.network/faucet"
