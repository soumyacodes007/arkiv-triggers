import type { Hex, LocalAccount } from "viem"
import type { SignerProvider } from "../crypto/signer"
import type { EndpointCircuitBreaker } from "../delivery/circuit-breaker"
import type { SealKeyProvider } from "../seal"
import type { ReceiptResult, Rule } from "../schema"

/** Everything an action may use when a rule fires. Actions never see code from the rule. */
export type ActionContext = {
  rule: Rule
  /** The block the rule was due at, and the head when it fired. */
  deadline: bigint
  firedAt: bigint
  /** Human-readable deadline time, for {time} in messages. */
  timeText: string
  /** A stable ID for this firing, the same across retries, so receivers can drop duplicates. */
  eventId: Hex
  account: LocalAccount
  /** The worker's private key, used only to open legacy v1 sealed chat IDs when no sealKeyProvider is given. */
  workerKey?: Hex
  /** Optional decoupled sealing key provider (supports KMS signers and v2 AAD sealing). */
  sealKeyProvider?: SealKeyProvider
  /** Optional decoupled EVM signer provider for webhook signing. */
  signer?: SignerProvider
  /** Optional secondary signers for zero-downtime webhook key rotation. */
  rotatingSigners?: readonly Pick<SignerProvider, "signMessage">[]
  /** An Arkiv wallet client for the worker's own writes (extend). */
  wallet: any
  /** Current `$expiresAt` of the target entity (for additive extend mode). */
  targetExpiresAt?: bigint
  /** Active network block time in milliseconds. */
  blockTimeMs?: number
  /** Maximum days allowed per extend action (policy guardrail). */
  maxExtendDays?: number
  /** Optional per-endpoint webhook circuit breaker. */
  circuitBreaker?: EndpointCircuitBreaker
  telegramToken?: string
  /** Optional proactive Telegram Bot API rate limiter (<= 28/s global, <= 1/s per chat). */
  telegramRateLimiter?: { acquire(chatId: string): Promise<number> }
  /** Development only: let webhooks reach localhost and private addresses. */
  allowLocal?: boolean
  fetch: typeof fetch
  /** Force DNS-pinned safeHttpPost even if `fetch` is present (worker default). */
  useSafeHttp?: boolean
}

export type ActionOutcome = { ok: boolean; result: ReceiptResult }

export type ActionRunner = (ctx: ActionContext) => Promise<ActionOutcome>
