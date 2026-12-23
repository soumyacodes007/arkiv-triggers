// Pluggable Coordinator interface (OSS OnChain HRW vs Local Solo vs Cloud Redis/Postgres).
// Browser-safe (zero node:* imports).

import type { Hex } from "viem"

export type TriggerCandidate = {
  key: Hex
  creator: Hex
  deadline: bigint
}

export type Lease = {
  workflowKey: Hex
  runId: string
  epoch: bigint
  workerId: string
  fencingToken: bigint
  leaseExpiresAtMs: number
  claimEntityKey?: Hex
}

export interface Coordinator {
  acquire(candidates: readonly TriggerCandidate[], head: bigint): Promise<Lease[]>
  renew(lease: Lease): Promise<Lease | undefined>
  release(lease: Lease): Promise<void>
}
