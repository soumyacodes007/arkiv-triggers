// PolicyEngine seam between OSS core (MIT) and OpenTrigger Cloud billing / Gas Tank.
// Browser-safe (zero node:* imports).

import type { Hex } from "viem"
import type { Rule } from "../schema"

export type PolicyDenyCode = "QUOTA_EXCEEDED" | "INSUFFICIENT_GAS_TANK" | "ACTION_NOT_PERMITTED" | "RATE_LIMITED"

export type PolicyDecision =
  | { allowed: true; receiptMode: "onchain" | "signed"; maxExtendDays?: number; reservationId?: string }
  | { allowed: false; code: PolicyDenyCode; reason: string }

export interface PolicyEngine {
  canExecute(ctx: {
    rule: Rule
    creator: Hex
    estimatedGasWei?: bigint
  }): Promise<PolicyDecision>

  onExecuted?(ctx: {
    decision: Extract<PolicyDecision, { allowed: true }>
    rule: Rule
    creator: Hex
    ok: boolean
    actualGasWei?: bigint
  }): Promise<void>
}
