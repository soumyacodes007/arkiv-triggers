// Rendezvous Hashing (HRW) primary/backup slot selection + Coordinators.
// Pure HRW helpers (`rendezvousScore`, `rendezvousRank`, `shouldClaimAtBlock`) are browser-safe.
//
// Primary worker (rank 0) claims at deadline - 8 blocks.
// Backup worker (rank 1) waits silently until deadline - 3 blocks (only claims if Primary missed).
// All other workers wait until deadline (cuts redundant claim contention gas by >90%).

import { type Hex, encodePacked, keccak256 } from "viem"
import type { Coordinator, Lease, TriggerCandidate } from "./interface"

export type ClaimWindowOptions = {
  primaryLeadBlocks?: bigint
  backupLeadBlocks?: bigint
}

/** Deterministic HRW score for `(worker, ruleOrWorkflowKey, epoch)`. Highest score wins rank 0. */
export function rendezvousScore(worker: Hex, key: Hex, epoch: bigint): bigint {
  return BigInt(keccak256(encodePacked(["address", "bytes32", "uint64"], [worker.toLowerCase() as Hex, key.toLowerCase() as Hex, epoch])))
}

/**
 * Returns 0-based HRW rank of `worker` among `onlineWorkers` (0 = Primary, 1 = Backup, ...).
 * Returns -1 if `worker` is not included in `onlineWorkers`.
 */
export function rendezvousRank(worker: Hex, key: Hex, epoch: bigint, onlineWorkers: readonly Hex[]): number {
  const me = worker.toLowerCase()
  const unique = [...new Set(onlineWorkers.map((w) => w.toLowerCase() as Hex))]
  if (!unique.includes(me as Hex)) unique.push(me as Hex)

  const ranked = unique
    .map((addr) => ({ addr, score: rendezvousScore(addr, key, epoch) }))
    .sort((a, b) => (a.score > b.score ? -1 : a.score < b.score ? 1 : a.addr < b.addr ? -1 : 1))

  return ranked.findIndex((r) => r.addr === me)
}

/** True if a worker of HRW `rank` should submit a claim at `head` for `deadline`. */
export function shouldClaimAtBlock(
  rank: number,
  head: bigint,
  deadline: bigint,
  opts: ClaimWindowOptions = {},
): boolean {
  const primaryLead = opts.primaryLeadBlocks ?? 8n
  const backupLead = opts.backupLeadBlocks ?? 3n
  if (rank <= 0) return head >= deadline - primaryLead
  if (rank === 1) return head >= deadline - backupLead
  return head >= deadline
}

/** Zero-gas single-worker local coordinator (`WORKER_MODE=own`). */
export class LocalSingleCoordinator implements Coordinator {
  #token = 0n
  readonly #leases = new Map<string, Lease>()

  constructor(private readonly workerId: string, private readonly leaseMs = 60_000) {}

  async acquire(candidates: readonly TriggerCandidate[], _head: bigint): Promise<Lease[]> {
    const out: Lease[] = []
    const now = Date.now()
    for (const c of candidates) {
      const k = `${c.key.toLowerCase()}:${c.deadline}`
      const existing = this.#leases.get(k)
      if (existing && existing.leaseExpiresAtMs > now) continue
      const lease: Lease = {
        workflowKey: c.key,
        runId: `run-${c.key.slice(2, 10)}-${c.deadline}`,
        epoch: c.deadline,
        workerId: this.workerId,
        fencingToken: ++this.#token,
        leaseExpiresAtMs: now + this.leaseMs,
      }
      this.#leases.set(k, lease)
      out.push(lease)
    }
    return out
  }

  async renew(lease: Lease): Promise<Lease | undefined> {
    const k = `${lease.workflowKey.toLowerCase()}:${lease.epoch}`
    const existing = this.#leases.get(k)
    if (!existing || existing.fencingToken !== lease.fencingToken) return undefined
    const renewed: Lease = { ...existing, leaseExpiresAtMs: Date.now() + this.leaseMs }
    this.#leases.set(k, renewed)
    return renewed
  }

  async release(lease: Lease): Promise<void> {
    const k = `${lease.workflowKey.toLowerCase()}:${lease.epoch}`
    const existing = this.#leases.get(k)
    if (existing && existing.fencingToken === lease.fencingToken) this.#leases.delete(k)
  }
}

export type OnChainHrwCoordinatorOptions = {
  workerAddress: Hex
  onlineWorkers: () => readonly Hex[]
  /** Fetches live claims scoped ONLY to the provided contender rule keys. */
  fetchClaimsFor: (keys: readonly Hex[]) => Promise<Map<string, { key: Hex; worker: Hex; createdAt: bigint; expiresAt: bigint }[]>>
  submitClaim: (ruleKey: Hex, deadline: bigint) => Promise<Hex | undefined>
  claimWindow?: ClaimWindowOptions
  leaseMs?: number
}

/**
 * Permissionless multi-worker coordinator using Rendezvous Hashing (HRW) staggered claims
 * and scoped claim lookups (eliminates global `liveClaims()` scans & cuts contention gas >90%).
 */
export class OnChainHrwCoordinator implements Coordinator {
  #token = 0n

  constructor(private readonly opts: OnChainHrwCoordinatorOptions) {}

  async acquire(candidates: readonly TriggerCandidate[], head: bigint): Promise<Lease[]> {
    if (!candidates.length) return []
    const me = this.opts.workerAddress.toLowerCase()
    const peers = this.opts.onlineWorkers()

    // Filter to candidates whose HRW staggered claim window is currently open for this worker.
    const eligible = candidates.filter((c) => {
      const rank = rendezvousRank(this.opts.workerAddress, c.key, c.deadline, peers)
      return shouldClaimAtBlock(rank, head, c.deadline, this.opts.claimWindow)
    })
    if (!eligible.length) return []

    // Scoped claim lookup in chunks of 20 keys (never downloads the entire chain's claims).
    const claims = new Map<string, { key: Hex; worker: Hex; createdAt: bigint; expiresAt: bigint }[]>()
    for (let i = 0; i < eligible.length; i += 20) {
      const chunk = eligible.slice(i, i + 20).map((c) => c.key)
      const part = await this.opts.fetchClaimsFor(chunk)
      for (const [k, v] of part) claims.set(k.toLowerCase(), v)
    }

    const toClaim: TriggerCandidate[] = []
    const won: Lease[] = []
    const leaseMs = this.opts.leaseMs ?? 60_000

    for (const c of eligible) {
      const existing = claims.get(c.key.toLowerCase()) ?? []
      const winner = [...existing].sort((a, b) =>
        a.createdAt === b.createdAt ? (a.key.toLowerCase() < b.key.toLowerCase() ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1,
      )[0]
      if (!winner) {
        toClaim.push(c)
      } else if (winner.worker.toLowerCase() === me) {
        won.push({
          workflowKey: c.key,
          runId: `run-${c.key.slice(2, 10)}-${c.deadline}`,
          epoch: c.deadline,
          workerId: this.opts.workerAddress,
          fencingToken: ++this.#token,
          leaseExpiresAtMs: Date.now() + leaseMs,
          claimEntityKey: winner.key,
        })
      }
      // If another worker holds a live claim, stay silent.
    }

    for (const c of toClaim) {
      const claimEntityKey = await this.opts.submitClaim(c.key, c.deadline)
      won.push({
        workflowKey: c.key,
        runId: `run-${c.key.slice(2, 10)}-${c.deadline}`,
        epoch: c.deadline,
        workerId: this.opts.workerAddress,
        fencingToken: ++this.#token,
        leaseExpiresAtMs: Date.now() + leaseMs,
        claimEntityKey,
      })
    }

    return won
  }

  async renew(lease: Lease): Promise<Lease | undefined> {
    return { ...lease, leaseExpiresAtMs: Date.now() + (this.opts.leaseMs ?? 60_000) }
  }

  async release(_lease: Lease): Promise<void> {
    // On-chain claims lapse naturally via Arkiv TTL.
  }
}
