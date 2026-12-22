import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import type { Hex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { RUNNERS } from "../src/actions/index"
import type { ActionContext } from "../src/actions/types"
import { RESPONSE_MAX_BYTES, isPrivateIp, safeHttpPost } from "../src/delivery/http-client"
import { LocalPolicyEngine } from "../src/policy/local"
import type { Rule } from "../src/schema"
import {
  SEALED_V2_PREFIX,
  SealError,
  openSealedAny,
  openSealedV2,
  sealForWorker,
  sealForWorkerV2,
  sealKeyProviderFromRaw,
  sealKeyProviderFromWorkerKey,
} from "../src/seal"
import { WEBHOOK_HEADERS, signWebhook, verifyWebhook } from "../src/webhook"

test("Svix v2 webhook signing enforces replay tolerance and supports key rotation", async () => {
  const oldWorker = privateKeyToAccount(generatePrivateKey())
  const newWorker = privateKeyToAccount(generatePrivateKey())
  const body = JSON.stringify({ event: "e1", ok: true })
  const eventId = `0x${"aa".repeat(32)}`
  const nowSec = 1_800_000_000

  const sig = await signWebhook(eventId, nowSec, body, [oldWorker, newWorker])
  const headers = {
    [WEBHOOK_HEADERS.event]: eventId,
    [WEBHOOK_HEADERS.timestamp]: String(nowSec),
    [WEBHOOK_HEADERS.signature]: sig,
  }

  // Valid for both old and rotated trusted worker addresses.
  assert.deepEqual(await verifyWebhook(body, headers, [oldWorker.address], { nowSec }), { ok: true, worker: oldWorker.address, version: "v2" })
  assert.deepEqual(await verifyWebhook(body, headers, [newWorker.address], { nowSec }), { ok: true, worker: newWorker.address, version: "v2" })

  // Replay outside ±300s window is refused.
  const stale = await verifyWebhook(body, headers, [newWorker.address], { nowSec: nowSec + 301 })
  assert.equal(stale.ok, false)
  if (!stale.ok) assert.match(stale.reason, /tolerance/)

  // Future timestamp outside ±300s window is refused.
  const future = await verifyWebhook(body, headers, [newWorker.address], { nowSec: nowSec - 301 })
  assert.equal(future.ok, false)

  // Tampered body or event ID fails.
  assert.equal((await verifyWebhook(body + " ", headers, [newWorker.address], { nowSec })).ok, false)
  assert.equal((await verifyWebhook(body, { ...headers, [WEBHOOK_HEADERS.event]: "0xbb" }, [newWorker.address], { nowSec })).ok, false)

  // Legacy v1 fallback is opt-in only.
  const v1Sig = await oldWorker.signMessage({ message: body })
  assert.equal((await verifyWebhook(body, { [WEBHOOK_HEADERS.signature]: v1Sig }, [oldWorker.address])).ok, false)
  assert.deepEqual(await verifyWebhook(body, { [WEBHOOK_HEADERS.signature]: v1Sig }, [oldWorker.address], { acceptLegacyV1: true }), {
    ok: true,
    worker: oldWorker.address,
    version: "v1",
  })
})

test("SSRF CIDR guard blocks all private, loopback, CGNAT, metadata, and special IPv6 ranges", () => {
  const blocked = [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.5.4",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "64:ff9b::7f00:1",
    "64:ff9b:1::1",
    "100::1",
    "2001:0000::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "fd00::1",
    "fe80::1",
    "ff02::1",
  ]
  for (const ip of blocked) {
    assert.equal(isPrivateIp(ip), true, `expected ${ip} to be blocked`)
  }
  for (const pub of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isPrivateIp(pub), false, `expected ${pub} to be public`)
  }
})

test("safeHttpPost resolves DNS only once (no TOCTOU rebinding) and rejects mixed private answers", async (t) => {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("ok-from-pinned")
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  t.after(() => srv.close())
  const port = (srv.address() as AddressInfo).port

  // Mixed public + private DNS answer must be refused.
  await assert.rejects(
    safeHttpPost(`http://evil.example:${port}/hook`, {
      headers: { "content-type": "application/json" },
      body: "{}",
      timeoutMs: 2_000,
      dnsLookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    }),
    /private address/,
  )

  // Rebinding test: dnsLookup returns allowed IP on call #1 and private IP on call #2.
  // Because safeHttpPost resolves ONCE and pins the IP, dnsLookup is called exactly once.
  let calls = 0
  const res = await safeHttpPost(`http://rebind.example:${port}/hook`, {
    headers: { "content-type": "application/json" },
    body: "{}",
    timeoutMs: 2_000,
    allowLocal: true,
    dnsLookup: async () => {
      calls++
      if (calls === 1) return [{ address: "127.0.0.1", family: 4 }]
      throw new Error("DNS must never be queried a second time!")
    },
  })
  assert.equal(calls, 1)
  assert.equal(res.status, 200)
  assert.equal(res.bodyExcerpt, "ok-from-pinned")
})

test("safeHttpPost caps response body reads to 20 KB", async (t) => {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("A".repeat(120_000))
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  t.after(() => srv.close())
  const port = (srv.address() as AddressInfo).port

  const res = await safeHttpPost(`http://127.0.0.1:${port}/big`, {
    headers: { "content-type": "application/json" },
    body: "{}",
    timeoutMs: 2_000,
    allowLocal: true,
  })
  assert.equal(res.status, 200)
  assert.equal(Buffer.byteLength(res.bodyExcerpt, "utf8"), RESPONSE_MAX_BYTES)
})

test("sealed:v2 binds ciphertext to AAD context and supports decoupled key rotation", () => {
  const oldSealPriv = generatePrivateKey()
  const newSealPriv = generatePrivateKey()
  const oldProvider = sealKeyProviderFromRaw(oldSealPriv, { version: 1 })
  const rotatedProvider = sealKeyProviderFromRaw(newSealPriv, { version: 2, previousSecrets: [oldSealPriv] })

  const aad = {
    creator: `0x${"c1".repeat(20)}` as Hex,
    worker: `0x${"w1".repeat(20)}` as Hex,
    field: "chat",
    app: "demo",
  }

  const sealedV2 = sealForWorkerV2("987654321", oldProvider.publicKey, aad)
  assert.ok(sealedV2.startsWith(SEALED_V2_PREFIX))

  // Opens cleanly under rotated provider carrying old secret.
  assert.equal(openSealedV2(sealedV2, rotatedProvider, aad), "987654321")
  assert.equal(openSealedAny(sealedV2, rotatedProvider, aad), "987654321")

  // Ciphertext transplant attack: changing creator, worker, field, or app MUST fail.
  assert.throws(() => openSealedV2(sealedV2, rotatedProvider, { ...aad, creator: `0x${"c2".repeat(20)}` as Hex }), SealError)
  assert.throws(() => openSealedV2(sealedV2, rotatedProvider, { ...aad, worker: `0x${"w2".repeat(20)}` as Hex }), SealError)
  assert.throws(() => openSealedV2(sealedV2, rotatedProvider, { ...aad, field: "url" }), SealError)
  assert.throws(() => openSealedV2(sealedV2, rotatedProvider, { ...aad, app: "other" }), SealError)

  // Legacy v1 still opens via openSealedAny.
  const workerPriv = generatePrivateKey()
  const workerProvider = sealKeyProviderFromWorkerKey(workerPriv)
  const v1 = sealForWorker("legacy-chat", workerProvider.publicKey)
  assert.equal(openSealedAny(v1, workerProvider), "legacy-chat")
})

test("LocalPolicyEngine blocks free public extend, enforces caps and rate limits", async () => {
  const workerAddr = `0x${"aa".repeat(20)}` as Hex
  const stranger = `0x${"b1".repeat(20)}` as Hex
  const friend = `0x${"c1".repeat(20)}` as Hex

  const policy = new LocalPolicyEngine({
    mode: "any",
    workerAddress: workerAddr,
    allowPublicExtend: false,
    allowedCreators: [friend],
    maxExtendDays: 30,
    maxRunsPerCreatorPerHour: 2,
  })

  const makeRule = (overrides: Partial<Rule>): Rule =>
    ({
      key: `0x${"11".repeat(32)}` as Hex,
      creator: stranger,
      owner: stranger,
      createdAt: 1n,
      expiresAt: 999n,
      v: 1,
      trigger: { on: "expire", target: `0x${"22".repeat(32)}` as Hex },
      action: "receipt",
      worker: "any",
      repeat: "once",
      retries: 1,
      ...overrides,
    }) as Rule

  // Public extend denied by default.
  const d1 = await policy.canExecute({ rule: makeRule({ action: "extend", extendDays: 7 }), creator: stranger })
  assert.equal(d1.allowed, false)
  if (!d1.allowed) assert.equal(d1.code, "ACTION_NOT_PERMITTED")

  // Allowlisted creator allowed up to maxExtendDays.
  const d2 = await policy.canExecute({ rule: makeRule({ action: "extend", extendDays: 14, creator: friend }), creator: friend })
  assert.equal(d2.allowed, true)
  const d3 = await policy.canExecute({ rule: makeRule({ action: "extend", extendDays: 31, creator: friend }), creator: friend })
  assert.equal(d3.allowed, false)

  // Rate limit triggers on 3rd public execution within 1 hour.
  assert.equal((await policy.canExecute({ rule: makeRule({ action: "receipt" }), creator: stranger })).allowed, true)
  assert.equal((await policy.canExecute({ rule: makeRule({ action: "receipt" }), creator: stranger })).allowed, true)
  const d4 = await policy.canExecute({ rule: makeRule({ action: "receipt" }), creator: stranger })
  assert.equal(d4.allowed, false)
  if (!d4.allowed) assert.equal(d4.code, "RATE_LIMITED")
})

test("extend action defaults to additive mode instead of resetting from now", async () => {
  const key = generatePrivateKey()
  const account = privateKeyToAccount(key)
  let capturedExpires: any
  const baseCtx: ActionContext = {
    rule: {
      key: `0x${"11".repeat(32)}` as Hex,
      creator: account.address,
      owner: account.address,
      createdAt: 1n,
      expiresAt: 100_000n,
      v: 1,
      trigger: { on: "expire", target: `0x${"22".repeat(32)}` as Hex },
      action: "extend",
      extendDays: 1,
      worker: "any",
      repeat: "once",
      retries: 0,
    } as Rule,
    deadline: 50_000n,
    firedAt: 49_000n,
    targetExpiresAt: 50_000n,
    blockTimeMs: 2_000,
    timeText: "2026-12-21 12:00 UTC",
    eventId: `0x${"ee".repeat(32)}` as Hex,
    account,
    workerKey: key,
    wallet: {
      extendEntity: async (p: any) => {
        capturedExpires = p.expiration
        return { expiresAt: 93_200n }
      },
    },
    fetch,
  }

  const out = await RUNNERS.extend(baseCtx)
  assert.equal(out.ok, true)
  // 50_000 + (86_400_000 / 2_000) = 93_200 blocks.
  assert.deepEqual(capturedExpires, { minLifetime: 0n, expiresAt: 93_200n })
})
