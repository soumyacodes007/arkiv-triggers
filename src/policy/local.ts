// Default OSS PolicyEngine: prevents open-wallet drain from stranger `worker: "any"` extend rules,
// enforces maxExtendDays, and applies a per-creator hourly rate cap in `any` mode.
// Browser-safe (zero node:* imports).

import type { Hex } from "viem"
import type { PolicyDecision, PolicyEngine } from "./interface"

export type LocalPolicyOptions = {
  mode: "any" | "own"
  workerAddress: Hex
  /** Allow strangers to spend this worker's GLM via `extend`. Default: false (closes wallet drain vector). */
  allowPublicExtend?: boolean
  /** Optional allowlist of creators allowed to run restricted actions like `extend`. */
  allowedCreators?: readonly Hex[]
  /** Maximum days allowed per `extend` action. Default: 90. */
  maxExtendDays?: number
  /** Maximum rule executions per creator per hour in `any` mode. Default: 120. */
  maxRunsPerCreatorPerHour?: number
  now?: () => number
}

const HOUR_MS = 3_600_000

export class LocalPolicyEngine implements PolicyEngine {
  readonly #allowPublicExtend: boolean
  readonly #allowedCreators: Set<string>
  readonly #maxExtendDays: number
  readonly #maxPerHour: number
  readonly #now: () => number
  readonly #history = new Map<string, number[]>()

  constructor(private readonly opts: LocalPolicyOptions) {
    this.#allowPublicExtend = opts.allowPublicExtend ?? false
    this.#allowedCreators = new Set((opts.allowedCreators ?? []).map((a) => a.toLowerCase()))
    this.#maxExtendDays = opts.maxExtendDays ?? 90
    this.#maxPerHour = opts.maxRunsPerCreatorPerHour ?? 120
    this.#now = opts.now ?? Date.now
  }

  async canExecute({ rule, creator }: Parameters<PolicyEngine["canExecute"]>[0]): Promise<PolicyDecision> {
    const creatorLower = creator.toLowerCase()
    const isAssignedToMe = rule.worker.toLowerCase() === this.opts.workerAddress.toLowerCase()
    const isAllowlisted = this.#allowedCreators.has(creatorLower)

    // `own` mode only runs rules explicitly assigned to this worker.
    if (this.opts.mode === "own" && !isAssignedToMe) {
      return { allowed: false, code: "ACTION_NOT_PERMITTED", reason: "worker is in own mode" }
    }

    // Close the v1 open-wallet drain vector: forbid public `extend` unless explicitly opted in or allowlisted.
    if (rule.action === "extend") {
      if (!this.#allowPublicExtend && this.opts.mode === "any" && !isAllowlisted && !isAssignedToMe) {
        return {
          allowed: false,
          code: "ACTION_NOT_PERMITTED",
          reason: "public extend is disabled on this worker (set ALLOW_PUBLIC_EXTEND=true or use your own worker)",
        }
      }
      if ((rule.extendDays ?? 0) > this.#maxExtendDays) {
        return {
          allowed: false,
          code: "ACTION_NOT_PERMITTED",
          reason: `extendDays (${rule.extendDays}) exceeds worker cap (${this.#maxExtendDays})`,
        }
      }
    }

    // Apply per-creator hourly rate limit in `any` mode.
    if (this.opts.mode === "any" && !isAllowlisted && !isAssignedToMe && this.#maxPerHour > 0) {
      const now = this.#now()
      const cutoff = now - HOUR_MS
      const bucket = (this.#history.get(creatorLower) ?? []).filter((t) => t > cutoff)
      if (bucket.length >= this.#maxPerHour) {
        this.#history.set(creatorLower, bucket)
        return {
          allowed: false,
          code: "RATE_LIMITED",
          reason: `creator exceeded ${this.#maxPerHour} runs/hour limit on this public worker`,
        }
      }
      bucket.push(now)
      this.#history.set(creatorLower, bucket)
    }

    return { allowed: true, receiptMode: "onchain", maxExtendDays: this.#maxExtendDays }
  }
}
