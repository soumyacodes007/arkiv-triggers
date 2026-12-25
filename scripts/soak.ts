// Deterministic high-throughput soak & chaos benchmark for OpenTrigger v1.0 readiness.
// Verifies:
//   - 1,000 concurrent workflow triggers across 2 competing CloudCoordinator replicas -> 0 duplicates, 0 dropped
//   - Rendezvous Hashing (HRW) deterministic winner selection across peer cluster
//   - Double-entry Gas Tank ledger exact 1-wei conservation across 10 tenants & 1,000 settlements
//   - BoundedCache strict maxSize eviction under burst pressure

import type { Hex } from "viem"
import { InMemoryCloudSql, PostgresCloudCoordinator } from "../src/coord/cloud"
import { selectFairBatch } from "../src/coord/fair-queue"
import { rendezvousRank } from "../src/coord/onchain-hrw"
import { GasTankLedger, MemoryGasTankStore, applyMarginWei } from "../src/policy/gas-tank"
import { BoundedCache } from "../src/storage/lru"

const TRIGGER_COUNT = 1_000
const TENANT_COUNT = 10
const MARGIN_BPS = 1800
const DEPOSIT_WEI = 10_000_000_000_000_000n // 0.01 GLM per tenant
const EST_GAS_WEI = 1_200_000_000_000n
const ACTUAL_GAS_WEI = 987_654_321_013n // intentionally odd wei for exact conservation check

function keyFor(i: number): Hex {
  return `0x${(i + 1).toString(16).padStart(64, "0")}` as Hex
}

function creatorFor(tenantIdx: number): Hex {
  return `0x${(tenantIdx + 1).toString(16).padStart(40, "0")}` as Hex
}

async function main() {
  const started = Date.now()

  // 1. Two competing PostgresCloudCoordinator replicas racing over 1,000 triggers.
  const sharedSql = new InMemoryCloudSql()
  const coordA = new PostgresCloudCoordinator(sharedSql, "worker-a", { leaseMs: 60_000 })
  const coordB = new PostgresCloudCoordinator(sharedSql, "worker-b", { leaseMs: 60_000 })

  const candidates = Array.from({ length: TRIGGER_COUNT }, (_, i) => ({
    key: keyFor(i),
    creator: creatorFor(i % TENANT_COUNT),
    deadline: BigInt(100_000 + (i % 50)),
    epoch: BigInt(100_000 + (i % 50)),
  }))

  // Check WFQ fairness capping batch evenly across tenants.
  const fairSample = selectFairBatch(candidates, (c) => c.creator, 50)
  const perTenantCounts = new Map<string, number>()
  for (const c of fairSample) {
    perTenantCounts.set(c.creator, (perTenantCounts.get(c.creator) ?? 0) + 1)
  }
  const fairBalanced = perTenantCounts.size === TENANT_COUNT && [...perTenantCounts.values()].every((n) => n === 5)

  // Check HRW determinism across worker ordering.
  const workers: Hex[] = [creatorFor(100), creatorFor(101), creatorFor(102)]
  const hrwRanksA = candidates.slice(0, 100).map((c) => rendezvousRank(workers[0]!, c.key, c.deadline, workers))
  const hrwRanksB = candidates.slice(0, 100).map((c) => rendezvousRank(workers[0]!, c.key, c.deadline, [...workers].reverse()))
  const hrwDeterministic = hrwRanksA.every((r, i) => r === hrwRanksB[i])

  const fired = new Map<string, string[]>()
  let duplicates = 0
  await Promise.all([
    ...candidates.map(async (c) => {
      const wonA = await coordA.acquire([c], c.deadline)
      if (wonA.length) {
        const list = fired.get(c.key) ?? []
        list.push("worker-a")
        fired.set(c.key, list)
      }
    }),
    ...candidates.map(async (c) => {
      const wonB = await coordB.acquire([c], c.deadline)
      if (wonB.length) {
        const list = fired.get(c.key) ?? []
        list.push("worker-b")
        fired.set(c.key, list)
      }
    }),
  ])

  for (const winners of fired.values()) {
    if (winners.length > 1) duplicates += winners.length - 1
  }
  const dropped = TRIGGER_COUNT - fired.size

  // 2. Gas Tank exact 1-wei double-entry conservation across 10 tenants x 100 settlements each.
  const store = new MemoryGasTankStore()
  const ledger = new GasTankLedger(store)
  for (let t = 0; t < TENANT_COUNT; t++) {
    await ledger.deposit(`tenant-${t}`, DEPOSIT_WEI, { source: "glm" })
  }
  for (let i = 0; i < TRIGGER_COUNT; i++) {
    const tenantId = `tenant-${i % TENANT_COUNT}`
    const runId = `soak-run-${i}`
    const res = await ledger.reserve(tenantId, EST_GAS_WEI, { marginBps: MARGIN_BPS, runId })
    if (!res.ok) throw new Error(`GasTank reserve failed for ${tenantId} run ${runId}: ${res.reason}`)
    await ledger.settle(res.reservation.reservationId, ACTUAL_GAS_WEI, `0x${i.toString(16).padStart(64, "0")}`)
  }

  const expectedChargePerRun = applyMarginWei(ACTUAL_GAS_WEI, MARGIN_BPS)
  const expectedBalancePerTenant = DEPOSIT_WEI - expectedChargePerRun * BigInt(TRIGGER_COUNT / TENANT_COUNT)
  let gasTankExactWeiConservation = true
  for (let t = 0; t < TENANT_COUNT; t++) {
    const bal = await ledger.getBalance(`tenant-${t}`)
    if (bal.balanceWei !== expectedBalancePerTenant || bal.reservedWei !== 0n) {
      gasTankExactWeiConservation = false
    }
  }

  // 3. BoundedCache strict cap under burst writes (simulates steady RSS).
  const maxCache = 250
  const cache = new BoundedCache<string, number>({ maxSize: maxCache, ttlMs: 60_000 })
  for (let i = 0; i < 5_000; i++) cache.set(`k-${i}`, i)
  const boundedCacheMaxSizeRespected = cache.size <= maxCache

  const durationMs = Date.now() - started
  const report = {
    triggers: TRIGGER_COUNT,
    tenants: TENANT_COUNT,
    replicas: 2,
    firedCount: fired.size,
    duplicates,
    dropped,
    fairBalanced,
    hrwDeterministic,
    gasTankExactWeiConservation,
    expectedBalancePerTenant: expectedBalancePerTenant.toString(),
    boundedCacheSize: cache.size,
    boundedCacheMaxSizeRespected,
    durationMs,
  }

  console.log(JSON.stringify(report, null, 2))

  if (
    duplicates !== 0 ||
    dropped !== 0 ||
    !fairBalanced ||
    !hrwDeterministic ||
    !gasTankExactWeiConservation ||
    !boundedCacheMaxSizeRespected
  ) {
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
