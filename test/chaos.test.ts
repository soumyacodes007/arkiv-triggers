import assert from "node:assert/strict"
import { test } from "node:test"
import { ExpirationTime, bytes, defineSchema } from "@arkiv-network/sdk"
import { type Hex, hexToBytes } from "viem"
import { EndpointCircuitBreaker } from "../src/delivery/circuit-breaker"
import { EventIngester } from "../src/ingester/ingester"
import { SharedBlockClock } from "../src/network/clock"
import { NETWORKS } from "../src/network/registry"
import { createResilientFetch } from "../src/network/transport"
import { redactKeysAndSecrets } from "../src/obs/logger"
import { MetricsRegistry } from "../src/obs/metrics"
import { BoundedCache } from "../src/storage/lru"
import { openSqliteStorage } from "../src/storage/sqlite"
import { MemoryStorageAdapter } from "../src/storage/store"
import { GroupCommitWriter } from "../src/writer/writer"

test("Chaos 1: Writer v2 prevents double-write after post-inclusion RPC timeout", async () => {
  let batchCalls = 0
  let nonce = 7
  const writer = new GroupCommitWriter({
    address: `0x${"aa".repeat(20)}` as Hex,
    coalesceMs: 0,
    reader: {
      getTransactionCount: async () => nonce,
    },
    wallet: {
      executeBatch: async () => {
        batchCalls++
        // Simulate tx actually mining on-chain, then HTTP response timing out.
        nonce = 8
        throw new Error("HTTP request timed out after 30000 ms")
      },
    },
  })

  const DummySchema = defineSchema({ id: bytes() })
  const key = await writer.submit({ create: { schema: DummySchema, values: { id: bytes(new Uint8Array()) }, expiration: ExpirationTime.fromSeconds(60) } }, 0)
  assert.equal(key, undefined)
  assert.equal(batchCalls, 1, "MUST NOT blindly retry after nonce advanced on-chain")
})

test("Chaos 1b: Writer v2 safely bisects definitive pre-inclusion reverts", async () => {
  const succeeded: string[] = []
  const DummySchema = defineSchema({ id: bytes() })
  const writer = new GroupCommitWriter({
    address: `0x${"aa".repeat(20)}` as Hex,
    coalesceMs: 10,
    wallet: {
      executeBatch: async (batch) => {
        const ids = (batch.creates ?? []).map((c) => {
          const v = c.values.id.value
          const raw = typeof v === "string" ? hexToBytes(v as Hex) : v
          return new TextDecoder().decode(raw)
        })
        if (ids.includes("bad")) throw new Error("execution reverted: invalid attribute")
        succeeded.push(...ids)
        return { createdEntities: ids.map((_, i) => `0x${String(i + 1).padStart(64, "0")}` as Hex) }
      },
    },
  })

  const mk = (id: string) => ({ create: { schema: DummySchema, values: { id: bytes(new TextEncoder().encode(id)) }, expiration: ExpirationTime.fromSeconds(60) } })
  const results = await Promise.allSettled([
    writer.submit(mk("good-1"), 0),
    writer.submit(mk("bad"), 0),
    writer.submit(mk("good-2"), 0),
  ])
  assert.equal(results[0].status, "fulfilled")
  assert.equal(results[1].status, "rejected")
  assert.equal(results[2].status, "fulfilled")
  assert.deepEqual(succeeded.sort(), ["good-1", "good-2"])
})

test("Chaos 2: Resilient multi-RPC fails over immediately on 429 Retry-After: 3217", async () => {
  const calls: string[] = []
  const quotas: number[] = []
  const fetchFn = createResilientFetch(
    [
      { url: "https://rpc1.example", weight: 100 },
      { url: "https://rpc2.example", weight: 1 },
    ],
    {
      random: () => 0.1, // always prefer rpc1 when healthy
      onQuota: (q) => {
        if (q.remaining !== undefined) quotas.push(q.remaining)
      },
      fetchFn: async (url) => {
        calls.push(String(url))
        if (String(url).includes("rpc1")) {
          return new Response('{"error":"QUOTA_EXCEEDED"}', { status: 429, headers: { "retry-after": "3217", "x-ratelimit-remaining": "0" } })
        }
        return new Response('{"result":"0x10"}', { status: 200, headers: { "x-ratelimit-remaining": "95" } })
      },
    },
  )

  const started = Date.now()
  const res = await fetchFn("https://rpc1.example", { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  assert.ok(Date.now() - started < 1_000, "must fail over without sleeping on Retry-After")
  assert.deepEqual(calls, ["https://rpc1.example", "https://rpc2.example"])
  assert.deepEqual(quotas, [0, 95])
})

test("Chaos 3: SharedBlockClock wakes 20 deadlines from one head advance", async () => {
  let polls = 0
  const clock = new SharedBlockClock({
    getBlockNumber: async () => {
      polls++
      return 100n
    },
  })
  clock.notifyBlock(95n)
  const resolved: bigint[] = []
  const waiters = Array.from({ length: 20 }, (_, i) =>
    clock.waitUntil(BigInt(96 + (i % 5))).then((b) => resolved.push(b)),
  )
  assert.equal(clock.waiterCount, 20)
  await clock.pollOnce()
  await Promise.all(waiters)
  assert.equal(polls, 1, "one poll serves all 20 deadlines")
  assert.equal(resolved.length, 20)
  assert.equal(clock.waiterCount, 0)
  clock.stop()
})

test("Chaos 4: EventIngester indexes deletions into SQLite (0-RPC wasDeleted) and abort preserves attempts", async () => {
  const storage = await openSqliteStorage(":memory:")
  const deletedKey = `0x${"de".repeat(32)}` as Hex
  let getLogsCalls = 0
  let abortOnNext = false
  const controller = new AbortController()

  const ingester = new EventIngester({
    network: {
      ...NETWORKS.rabdi,
      confirmationBlocks: 2,
      recovery: { enabled: true, maxBlockAge: 500n, maxBlocksPerRun: 20, batchSizeBlocks: 25n },
    },
    storage,
    reader: {
      getLogs: async ({ fromBlock, toBlock }) => {
        getLogsCalls++
        if (abortOnNext) {
          controller.abort()
          const err = new Error("aborted")
          err.name = "AbortError"
          throw err
        }
        if (fromBlock <= 105n && toBlock >= 105n) {
          return [{ args: { entityKey: deletedKey }, blockNumber: 105n, transactionHash: `0x${"11".repeat(32)}` }]
        }
        return []
      },
    },
  })

  // Anchor at block 100 (safeHead 98), then advance to 112 (safeHead 110).
  await ingester.syncTo(100n)
  await ingester.syncTo(112n)
  const callsAfterSync = getLogsCalls

  // Confirmation check MUST make 0 RPC calls!
  assert.equal(await ingester.wasDeleted(deletedKey, 98n, 110n), true)
  assert.equal(await ingester.wasDeleted(`0x${"aa".repeat(32)}` as Hex, 98n, 110n), false)
  assert.equal(getLogsCalls, callsAfterSync, "wasDeleted made zero eth_getLogs calls")

  // Plan a large gap and simulate SIGTERM abort mid-recovery: chunk must return to pending with 0 attempts burned.
  ingester.recovery.planGap(110n, 200n)
  abortOnNext = true
  const step = await ingester.recovery.runStep(async (from, to) => {
    controller.abort()
    const err = new Error("SIGTERM abort")
    err.name = "AbortError"
    throw err
  }, controller.signal)
  assert.equal(step.cancelled, true)
  const chunks = ingester.recovery.pendingChunks()
  assert.ok(chunks.length > 0)
  assert.equal(chunks[0].status, "pending")
  assert.equal(chunks[0].attempts, 0, "graceful abort must never consume a retry attempt")
  storage.close()
})

test("Chaos 5: CircuitBreaker opens on sustained failure, resets on 2xx; BoundedCache caps memory", () => {
  let now = 1_000_000
  const storage = new MemoryStorageAdapter()
  const breaker = new EndpointCircuitBreaker(storage, {
    failureThreshold: 3,
    disableAfterMs: 10_000,
    halfOpenCooldownMs: 5_000,
    now: () => now,
  })
  const key = "https://dead.example/hook"
  assert.equal(breaker.canAttempt(key), true)
  breaker.recordFailure(key, "500")
  now += 5_000
  breaker.recordFailure(key, "500")
  now += 6_000
  breaker.recordFailure(key, "500")
  assert.equal(breaker.stateOf(key), "open")
  assert.equal(breaker.canAttempt(key), false)

  // After cooldown -> half_open -> success closes immediately.
  now += 5_001
  assert.equal(breaker.canAttempt(key), true)
  assert.equal(breaker.stateOf(key), "half_open")
  breaker.recordSuccess(key)
  assert.equal(breaker.stateOf(key), "closed")

  // BoundedCache strictly caps size under 10k inserts.
  const cache = new BoundedCache<number, number>({ maxSize: 100 })
  for (let i = 0; i < 10_000; i++) cache.set(i, i)
  assert.equal(cache.size, 100)
  assert.equal(cache.get(0), undefined)
  assert.equal(cache.get(9_999), 9_999)
})

test("Chaos 6: MetricsRegistry renders Prometheus text and redactSecrets scrubs tokens/keys", () => {
  const m = new MetricsRegistry()
  m.headBlock.set(1234, { network: "arkiv-rabdi" })
  m.runsTotal.inc({ status: "ok", action: "webhook" }, 3)
  m.triggerLatencyBlocks.observe(1, { network: "arkiv-rabdi", trigkind: "expire" })
  const text = m.renderPrometheus()
  assert.match(text, /# TYPE opentrigger_head_block gauge/)
  assert.match(text, /opentrigger_head_block\{network="arkiv-rabdi"\} 1234/)
  assert.match(text, /opentrigger_runs_total\{action="webhook",status="ok"\} 3/)
  assert.match(text, /opentrigger_trigger_latency_blocks_count\{network="arkiv-rabdi",trigkind="expire"\} 1/)

  const scrubbed = redactKeysAndSecrets(
    "https://api.telegram.org/bot123456:ABCDEF_secret_token_123456/sendMessage Bearer supersecretkey 0x" + "ab".repeat(32),
  )
  assert.ok(!scrubbed.includes("ABCDEF_secret_token_123456"))
  assert.ok(!scrubbed.includes("supersecretkey"))
  assert.ok(!scrubbed.includes("ab".repeat(32)))
})
