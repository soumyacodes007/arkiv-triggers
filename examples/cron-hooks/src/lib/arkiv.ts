// Shared SDK setup. Everything here runs in the browser (client components only).
// No API key is used: reads go through Arkiv's free anonymous quota.
import { createPublicClient, createWalletClient } from "@arkiv-network/sdk"
import { tiramisu } from "@arkiv-network/sdk/chains"
import { createTriggers, DEFAULT_RPC_URL, validateRule, ruleWarnings, type RuleInput } from "arkiv-triggers"
import { custom, http } from "viem"
import type { Eip1193 } from "@/lib/wallet"

/** Written as the `app` attribute on every rule, so the table shows only this app's jobs. */
export const APP = "cron-hooks"

/** Read-only client: lists rules, receipts and workers. No wallet needed. */
export function readTriggers() {
  const publicClient = createPublicClient({
    chain: tiramisu,
    transport: http(DEFAULT_RPC_URL, { retryCount: 0 }),
  })
  return createTriggers({ publicClient, app: APP })
}

/** Write client for the connected wallet: creates and deletes rules. */
export function writeTriggers(eth: Eip1193, address: `0x${string}`) {
  const publicClient = createPublicClient({ chain: tiramisu, transport: http(DEFAULT_RPC_URL, { retryCount: 0 }) })
  const wallet = createWalletClient({ chain: tiramisu, transport: custom(eth), account: address })
  return createTriggers({ wallet, publicClient, app: APP })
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

/** Shortens a 0x address for display. The full value stays in the copy button. */
export function shortHex(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`
}
