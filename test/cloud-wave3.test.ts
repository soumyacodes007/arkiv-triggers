import assert from "node:assert/strict"
import { test } from "node:test"
import type { Hex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { InMemoryCloudSql, PostgresCloudCoordinator, RedisCloudCoordinator, type RedisLockClient } from "../src/coord/cloud"
import { DEFAULT_RETRY_SCHEDULE_SEC, DeliveryQueue, MAX_REPLAY_WINDOW_MS, MemoryDeliveryStore } from "../src/delivery/dlq"
import { handleTelegramWebhook } from "../src/delivery/telegram-webhook"
import { CloudBillingPolicyEngine, GasTankLedger, MemoryGasTankStore, applyMarginWei } from "../src/policy/gas-tank"
import {
  MerkleAnchorBatcher,
  createSignedReceipt,
  parseAnchor,
  verifyMerkleProof,
  verifySignedReceipt,
} from "../src/receipts/signed"
import { checkAttributes, type Rule } from "../src/schema"

const KEY_A = `0x${"aa".repeat(32)}` as Hex
const CREATOR = `0x${"c1".repeat(20)}` as Hex

test("PostgresCloudCoordinator enforces single HA winner and monotonic fencing tokens on takeover", async () => {
  let now = 1_000_000
  const sql = new InMemoryCloudSql()
  const r1 = new PostgresCloudCoordinator(sql, "pod-1", { leaseMs: 10_000, now: () => now })
  const r2 = new PostgresCloudCoordinator(sql, "pod-2", { leaseMs: 10_000, now: () => now })
  const candidate = { key: KEY_A, creator: CREATOR, deadline: 500n }

  // Race: only one replica wins.
  const [w1, w2] = await Promise.all([r1.acquire([candidate], 499n), r2.acquire([candidate], 499n)])
  assert.equal(w1.length + w2.length, 1)
  const firstLease = w1[0] ?? w2[0]
  assert.equal(firstLease.fencingToken, 1n)

  // Lease lapses -> pod-2 takes over with strictly higher fencing token.
  now += 10_001
  const second = await r2.acquire([candidate], 505n)
  assert.equal(second.length, 1)
  assert.equal(second[0].fencingToken, 2n)

  // Stale pod-1 renew/release MUST fail and leave pod-2's lease intact.
  assert.equal(await r1.renew(firstLease), undefined)
  await r1.release(firstLease)
  assert.ok(await r2.renew(second[0]))
})

test("RedisCloudCoordinator uses SET NX PX and Lua CAS renew/release", async () => {
  const store = new Map<string, string>()
  const counters = new Map<string, number>()
  const redis: RedisLockClient = {
    set: async (k, v, _m, _ttl, cond) => {
      if (cond === "NX" && store.has(k)) return null
      store.set(k, v)
      return "OK"
    },
    incr: async (k) => {
      const n = (counters.get(k) ?? 0) + 1
      counters.set(k, n)
      return n
    },
    eval: async (script, _n, key, val) => {
      if (store.get(String(key)) !== String(val)) return 0
      if (script.includes("del")) store.delete(String(key))
      return 1
    },
  }

  const c1 = new RedisCloudCoordinator(redis, "pod-1")
  const c2 = new RedisCloudCoordinator(redis, "pod-2")
  const cand = { key: KEY_A, creator: CREATOR, deadline: 100n }
  const l1 = await c1.acquire([cand], 99n)
  const l2 = await c2.acquire([cand], 99n)
  assert.equal(l1.length, 1)
  assert.equal(l2.length, 0)
  assert.ok(await c1.renew(l1[0]))
  // Stale token cannot release.
  await c2.release({ ...l1[0], workerId: "pod-2" })
  assert.ok(await c1.renew(l1[0]))
  await c1.release(l1[0])
  assert.equal((await c2.acquire([cand], 99n)).length, 1)
})

test("GasTankLedger settles accurately to 1 wei and CloudBillingPolicyEngine enforces tiers", async () => {
  const ledger = new GasTankLedger(new MemoryGasTankStore())
  await ledger.setLowWatermark("acme", 500n)
  await ledger.deposit("acme", 10_000n, { source: "stripe", ref: "pi_123" })

  // Reserve 1000 base wei at 20% margin (2000 bps) -> 1200 wei reserved.
  const res = await ledger.reserve("acme", 1_000n, { marginBps: 2000, runId: "r1" })
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.equal(res.reservation.reservedWei, 1_200n)

  // Settle actual 500 base wei -> 600 wei charged, 600 wei refunded immediately.
  const settled = await ledger.settle(res.reservation.reservationId, 500n, "0xtx")
  assert.equal(settled.chargedWei, applyMarginWei(500n, 2000))
  assert.equal(settled.chargedWei, 600n)
  assert.equal(settled.refundedWei, 600n)

  const bal = await ledger.getBalance("acme")
  assert.equal(bal.balanceWei, 9_400n)
  assert.equal(bal.reservedWei, 0n)
  assert.equal(bal.availableWei, 9_400n)

  // CloudBillingPolicyEngine: free tier denies extend; empty pro tank denies insufficient balance.
  let tier: "free" | "pro" = "free"
  const policy = new CloudBillingPolicyEngine({
    ledger,
    resolveTenant: () => ({ tenantId: tier === "free" ? "free-user" : "empty-pro", tier }),
    defaultEstimatedGasWei: 1_000n,
  })
  const extendRule = { key: KEY_A, creator: CREATOR, owner: CREATOR, createdAt: 1n, expiresAt: 999n, v: 1, trigger: { on: "expire", target: KEY_A }, action: "extend", extendDays: 7, worker: "any", repeat: "once", retries: 1 } as Rule

  const freeDeny = await policy.canExecute({ rule: extendRule, creator: CREATOR })
  assert.equal(freeDeny.allowed, false)
  if (!freeDeny.allowed) assert.equal(freeDeny.code, "ACTION_NOT_PERMITTED")

  tier = "pro"
  const emptyDeny = await policy.canExecute({ rule: extendRule, creator: CREATOR })
  assert.equal(emptyDeny.allowed, false)
  if (!emptyDeny.allowed) assert.equal(emptyDeny.code, "INSUFFICIENT_GAS_TANK")

  // Free tier webhook uses signed receipts with zero Gas Tank debit.
  tier = "free"
  const okFree = await policy.canExecute({ rule: { ...extendRule, action: "webhook" }, creator: CREATOR })
  assert.equal(okFree.allowed, true)
  if (okFree.allowed) assert.equal(okFree.receiptMode, "signed")
})

test("SignedReceipt + MerkleAnchorBatcher build verifiable O(log N) proofs and trg.anchor entity", async () => {
  const account = privateKeyToAccount(generatePrivateKey())
  const batcher = new MerkleAnchorBatcher(account.address, { windowMs: 3_600_000, maxBatchSize: 100 })
  const receipts = []

  for (let i = 0; i < 10; i++) {
    const sr = await createSignedReceipt(
      {
        workflow: KEY_A,
        ruleCreator: CREATOR,
        runId: `run-${i}`,
        stepId: "s1",
        action: "webhook.http",
        status: "ok",
        deadline: String(100 + i),
        firedAt: String(100 + i),
        worker: account.address,
        result: { code: 200 },
        reason: "ok",
      },
      account,
    )
    assert.equal((await verifySignedReceipt(sr, [account.address])).ok, true)
    assert.equal((await verifySignedReceipt({ ...sr, payload: { ...sr.payload, reason: "tampered" } })).ok, false)
    receipts.push(sr)
    batcher.add(sr)
  }

  const anchored = batcher.flush(true)!
  assert.equal(anchored.count, 10)
  assert.equal(anchored.fromBlock, 100n)
  assert.equal(anchored.toBlock, 109n)
  for (const sr of receipts) {
    const proof = anchored.proofsByHash.get(sr.receiptHash)!
    assert.equal(verifyMerkleProof(sr.receiptHash, proof, anchored.root), true)
    assert.equal(verifyMerkleProof(sr.receiptHash, proof, `0x${"00".repeat(32)}`), false)
  }

  // Validate on-chain `trg.anchor` SDK 1.0.1 schema round-trip.
  checkAttributes(anchored.createParams.values as any)
  const parsed = parseAnchor({
    $key: KEY_A,
    $creator: account.address,
    $createdAt: 110n,
    $attributes: anchored.createParams.values as any,
  })!
  assert.equal(parsed.root, anchored.root)
  assert.equal(parsed.count, 10n)
})

test("DeliveryQueue handles backoff, DLQ exhaustion, and [since, until] replay skipping succeeded", async () => {
  let now = 1_000_000
  const store = new MemoryDeliveryStore()
  const queue = new DeliveryQueue(store, { scheduleSec: [5, 10], now: () => now, random: () => 0.5 })

  assert.equal(DEFAULT_RETRY_SCHEDULE_SEC.length, 7)
  // 429 enforces 60s overload penalty, Retry-After clamped to [60s, 120s].
  assert.equal(queue.nextBackoffMs(0, { statusCode: 429, retryAfterHeader: "999999" }), 120_000)

  const okRec = await queue.enqueue({ eventId: "ev-ok", tenantId: "t1", workflowKey: KEY_A, destinationUrl: "https://a.example", body: "{}", headers: {} })
  await queue.enqueue({ eventId: "ev-fail", tenantId: "t1", workflowKey: KEY_A, destinationUrl: "https://b.example", body: "{}", headers: {} })

  // Attempt 1: ev-ok succeeds, ev-fail 500 -> retry.
  const p1 = await queue.processDue(async (r) => (r.deliveryId === okRec.deliveryId ? { ok: true, statusCode: 200 } : { ok: false, statusCode: 500 }))
  assert.deepEqual(p1, { processed: 2, succeeded: 1, retried: 1, deadLettered: 0 })

  // Attempt 2: ev-fail 500 again -> exhausted -> DLQ.
  now += 20_000
  const p2 = await queue.processDue(async () => ({ ok: false, statusCode: 500 }))
  assert.equal(p2.deadLettered, 1)

  // Also add a stale DLQ copy of ev-ok — replay MUST skip it since ev-ok already succeeded.
  await queue.enqueue({ eventId: "ev-ok", tenantId: "t1", workflowKey: KEY_A, destinationUrl: "https://a.example", body: "{}", headers: {} })
  await queue.processDue(async () => ({ ok: false, statusCode: 400 }))

  // Reject window > 14 days.
  await assert.rejects(() => queue.replayWindow({ sinceMs: now - MAX_REPLAY_WINDOW_MS - 1, untilMs: now }), /14 days/)

  const rep = await queue.replayWindow({ tenantId: "t1", sinceMs: 900_000, untilMs: now + 10_000 })
  assert.equal(rep.queued, 1)
  assert.equal(rep.skippedSucceeded, 1)

  const replayedDue = await store.listDue(now + 10_000, 10)
  assert.equal(replayedDue[0].triggerType, "manual")
  assert.equal(replayedDue[0].eventId, "ev-fail")
})

test("Stateless Telegram webhook rejects bad secret (401) and answers /start (200)", async () => {
  let sentBody: any
  const bad = await handleTelegramWebhook({
    secretToken: "super-secret",
    botToken: "bot-tok",
    headers: { "x-telegram-bot-api-secret-token": "wrong" },
    body: JSON.stringify({ message: { text: "/start", chat: { id: 42 } } }),
  })
  assert.equal(bad.status, 401)

  const ok = await handleTelegramWebhook({
    secretToken: "super-secret",
    botToken: "bot-tok",
    headers: { "x-telegram-bot-api-secret-token": "super-secret" },
    body: JSON.stringify({ message: { text: "/start", chat: { id: 4242 } } }),
    fetchFn: async (_u, init) => {
      sentBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.handled, true)
  assert.equal(ok.chatId, "4242")
  assert.equal(sentBody.chat_id, 4242)
  assert.match(sentBody.text, /4242/)
})
