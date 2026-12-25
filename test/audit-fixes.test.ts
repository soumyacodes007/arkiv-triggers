import assert from "node:assert/strict"
import { createServer } from "node:http"
import test from "node:test"
import { type Hex, encodeAbiParameters, encodeEventTopics, parseAbi, stringToHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { TelegramRateLimiter } from "../src/actions/telegram"
import { createCloudApiHandler } from "../src/cloud/api"
import { DeliveryQueue, MemoryDeliveryStore } from "../src/delivery/dlq"
import { ARKIV_EVENTS_ADDRESS, TYPES_V2 } from "../src/index"
import { GasTankLedger, MemoryGasTankStore } from "../src/policy/gas-tank"
import { startWorker } from "../src/worker"

const WORKER_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex
const WORKER_ACCT = privateKeyToAccount(WORKER_PK)
const CREATOR = "0x1111111111111111111111111111111111111111" as Hex
const TARGET_KEY = `0x${"55".repeat(32)}` as Hex
const ENTITY_CREATED_ABI = parseAbi([
  "event EntityCreated(bytes32 indexed entityKey, address indexed owner, uint64 expiresAt, uint8 creationFlags)",
])

function makeAuditMockFetch(opts: {
  head?: bigint
  workflows?: any[]
  collectionEntities?: any[]
  entityByKey?: Record<string, any>
}) {
  const head = opts.head ?? 500n
  let txSeq = 0
  const mockFetch: typeof fetch = async (_url, init) => {
    const raw = JSON.parse(String(init?.body ?? "{}"))
    const reqs = Array.isArray(raw) ? raw : [raw]
    const handle = (r: any) => {
      const m = r.method
      if (m === "eth_blockNumber") return { jsonrpc: "2.0", id: r.id, result: `0x${head.toString(16)}` }
      if (m === "eth_getBlockByNumber") {
        return { jsonrpc: "2.0", id: r.id, result: { number: `0x${head.toString(16)}`, hash: `0x${"11".repeat(32)}`, timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`, baseFeePerGas: "0x3b9aca00" } }
      }
      if (m === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: `0x${(7794095).toString(16)}` }
      if (m === "eth_getBalance") return { jsonrpc: "2.0", id: r.id, result: "0xde0b6b3a7640000" }
      if (m === "eth_getTransactionCount") return { jsonrpc: "2.0", id: r.id, result: `0x${txSeq.toString(16)}` }
      if (m === "eth_gasPrice" || m === "eth_maxPriorityFeePerGas") return { jsonrpc: "2.0", id: r.id, result: "0x3b9aca00" }
      if (m === "eth_estimateGas") return { jsonrpc: "2.0", id: r.id, result: "0x186a0" }
      if (m === "eth_feeHistory") return { jsonrpc: "2.0", id: r.id, result: { oldestBlock: "0x1", baseFeePerGas: ["0x3b9aca00", "0x3b9aca00"], gasUsedRatio: [0.1], reward: [["0x3b9aca00"]] } }
      if (m === "eth_getLogs") return { jsonrpc: "2.0", id: r.id, result: [] }
      if (m === "eth_sendRawTransaction") {
        txSeq++
        return { jsonrpc: "2.0", id: r.id, result: `0x${txSeq.toString(16).padStart(64, "0")}` }
      }
      if (m === "eth_getTransactionReceipt") {
        const hash = (r.params?.[0] ?? `0x${"01".padStart(64, "0")}`) as Hex
        const key = `0x${(txSeq + 10).toString(16).padStart(64, "0")}` as Hex
        const topics = encodeEventTopics({ abi: ENTITY_CREATED_ABI, eventName: "EntityCreated", args: { entityKey: key, owner: WORKER_ACCT.address } })
        const data = encodeAbiParameters([{ type: "uint64" }, { type: "uint8" }], [head + 500n, 0])
        return {
          jsonrpc: "2.0",
          id: r.id,
          result: {
            transactionHash: hash,
            transactionIndex: "0x0",
            blockHash: `0x${"11".repeat(32)}`,
            blockNumber: `0x${head.toString(16)}`,
            from: WORKER_ACCT.address,
            to: ARKIV_EVENTS_ADDRESS,
            cumulativeGasUsed: "0x186a0",
            gasUsed: "0x186a0",
            effectiveGasPrice: "0x77359400",
            contractAddress: null,
            logsBloom: `0x${"00".repeat(256)}`,
            status: "0x1",
            type: "0x2",
            logs: [{ address: ARKIV_EVENTS_ADDRESS, topics, data, blockNumber: `0x${head.toString(16)}`, blockHash: `0x${"11".repeat(32)}`, transactionHash: hash, transactionIndex: "0x0", logIndex: "0x0", removed: false }],
          },
        }
      }
      if (m === "arkiv_getEntity") {
        const k = String(r.params?.[0] ?? "").toLowerCase()
        return { jsonrpc: "2.0", id: r.id, result: opts.entityByKey?.[k] ?? null }
      }
      if (m === "arkiv_query") {
        const q = String(r.params?.[0] ?? "")
        if (q.includes(TYPES_V2.workflow)) return { jsonrpc: "2.0", id: r.id, result: { data: opts.workflows ?? [], blockNumber: `0x${head.toString(16)}` } }
        if (q.includes("escrow")) return { jsonrpc: "2.0", id: r.id, result: { data: opts.collectionEntities ?? [], blockNumber: `0x${head.toString(16)}` } }
        return { jsonrpc: "2.0", id: r.id, result: { data: [], blockNumber: `0x${head.toString(16)}` } }
      }
      if (m === "arkiv_getBlockTiming") {
        return { jsonrpc: "2.0", id: r.id, result: { currentBlock: Number(head), currentBlockTime: Math.floor(Date.now() / 1000), duration: 2 } }
      }
      return { jsonrpc: "2.0", id: r.id, result: null }
    }
    const out = Array.isArray(raw) ? reqs.map(handle) : handle(raw)
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } })
  }
  return mockFetch
}

test("TelegramRateLimiter enforces per-chat 1/s and global 28/s spacing", async () => {
  let clock = 10_000
  const waits: number[] = []
  const limiter = new TelegramRateLimiter({
    globalPerSec: 25, // 40ms interval
    perChatMinMs: 1_000,
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms)
      clock += ms
    },
  })

  assert.equal(await limiter.acquire("chat-1"), 0)
  // Different chat hits only global spacing (40ms)
  assert.equal(await limiter.acquire("chat-2"), 40)
  // Same chat-1 must wait remaining ~960ms
  const w3 = await limiter.acquire("chat-1")
  assert.equal(w3, 960)
  assert.deepEqual(waits, [40, 960])
})

test("startWorker dispatches collection.expiring, schedule.recurring, and resumes matched wait.entity waitpoint", async () => {
  const wfColKey = `0x${"21".repeat(32)}` as Hex
  const wfRecKey = `0x${"22".repeat(32)}` as Hex
  const wfWaitKey = `0x${"23".repeat(32)}` as Hex

  const mkWf = (key: Hex, payload: any, trigkind: string) => ({
    key,
    creator: CREATOR,
    owner: CREATOR,
    createdAt: "0x100",
    expiresAt: "0x2000",
    attributes: [
      { name: "type", type: "str", value: TYPES_V2.workflow },
      { name: "v", type: "i32", value: 2 },
      { name: "ver", type: "i32", value: 1 },
      { name: "app", type: "str", value: "arkiv-triggers" },
      { name: "slug", type: "str", value: payload.slug },
      { name: "trigkind", type: "str", value: trigkind },
      { name: "worker", type: "str", value: WORKER_ACCT.address.toLowerCase() },
      { name: "paused", type: "i32", value: 0 },
      { name: "shadow", type: "i32", value: 0 },
      { name: "receiptmode", type: "str", value: "signed" },
      { name: "payload", type: "bytes", value: stringToHex(JSON.stringify(payload)) },
    ],
  })

  const wfCol = mkWf(
    wfColKey,
    {
      slug: "escrow-col",
      name: "Escrow Collection",
      version: 1,
      trigger: { kind: "collection.expiring", where: 'app = "escrow"', leadBlocks: 100 },
      entryStepId: "rec",
      steps: { rec: { kind: "action", action: "arkiv.receipt", params: { message: "expiring" } } },
    },
    "collection.expiring",
  )

  const wfRec = mkWf(
    wfRecKey,
    {
      slug: "heartbeat-rec",
      name: "Recurring Check",
      version: 1,
      trigger: { kind: "schedule.recurring", everyBlocks: 100 },
      entryStepId: "rec",
      steps: { rec: { kind: "action", action: "arkiv.receipt", params: { message: "tick" } } },
    },
    "schedule.recurring",
  )

  const wfWait = mkWf(
    wfWaitKey,
    {
      slug: "wait-resume",
      name: "Wait Resume",
      version: 1,
      trigger: { kind: "schedule.block", fireAt: "490" },
      entryStepId: "gate",
      steps: {
        gate: {
          kind: "wait.entity",
          target: TARGET_KEY,
          where: { path: "entity.status", op: "eq", value: "paid" },
          timeoutBlocks: 200,
          onMatch: "done",
        },
        done: { kind: "action", action: "arkiv.receipt", params: { message: "resumed" } },
      },
    },
    "schedule.block",
  )

  const escrowEntity = {
    key: `0x${"88".repeat(32)}` as Hex,
    creator: CREATOR,
    owner: CREATOR,
    createdAt: "0x100",
    expiresAt: `0x${(550n).toString(16)}`, // expires in 50 blocks (<= leadBlocks 100)
    attributes: [{ name: "app", type: "str", value: "escrow" }],
  }

  const paidEntity = {
    key: TARGET_KEY,
    creator: CREATOR,
    owner: CREATOR,
    createdAt: "0x100",
    expiresAt: `0x${(2000n).toString(16)}`,
    attributes: [{ name: "status", type: "str", value: "paid" }],
  }

  const mockFetch = makeAuditMockFetch({
    head: 500n,
    workflows: [wfCol, wfRec, wfWait],
    collectionEntities: [escrowEntity],
    entityByKey: { [TARGET_KEY.toLowerCase()]: paidEntity },
  })

  const worker = await startWorker({
    privateKey: WORKER_PK,
    mode: "own",
    enableV2: true,
    receiptMode: "signed",
    pollMs: 60_000,
    heartbeatMs: 60_000,
    rpcUrl: "https://mock-arkiv.local",
    fetch: mockFetch,
    log: () => {},
  })

  try {
    await worker.tick() // triggers wfCol, wfRec, and creates waitpoint for wfWait
    await worker.tick() // evaluates waitingRuns -> matches paidEntity -> resumes wfWait!
    const s = worker.stats()
    assert.equal(s.workflows, 3)
    assert.ok(s.workflowRuns >= 4, `expected >= 4 workflow runs (col + rec + wait + resume), got ${s.workflowRuns}`)
    assert.ok(s.signedReceipts >= 4, `expected >= 4 signed receipts, got ${s.signedReceipts}`)
  } finally {
    await worker.stop()
  }
})

test("Cloud Control-Plane API enforces Bearer auth, Gas Tank deposits/balances, and DLQ replay", async () => {
  const dq = new DeliveryQueue(new MemoryDeliveryStore())
  const gt = new GasTankLedger(new MemoryGasTankStore())
  const apiKey = "ot_test_secret_123"

  // Seed one DLQ failure
  const rec = await dq.enqueue({
    eventId: "ev-1",
    tenantId: "tenant-1",
    workflowKey: `0x${"ab".repeat(32)}`,
    destinationUrl: "https://example.com/hook",
    body: "{}",
    headers: {},
  })
  await dq.processDue(async () => ({ ok: false, statusCode: 400, error: "bad request" }))
  assert.ok(rec.deliveryId)

  const handler = createCloudApiHandler({
    apiKey,
    deliveryQueue: dq,
    gasTank: gt,
    getStats: () => ({ workflows: 2 }),
  })
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) res.writeHead(404).end()
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const port = (server.address() as any).port
  const base = `http://127.0.0.1:${port}`

  try {
    // Public health check
    const h = await fetch(`${base}/v1/health`)
    assert.equal(h.status, 200)

    // Unauthenticated rejected
    const unauth = await fetch(`${base}/v1/runs`)
    assert.equal(unauth.status, 401)

    // Deposit + query Gas Tank
    const dep = await fetch(`${base}/v1/gas-tank/deposit`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ tenantId: "tenant-1", amountWei: "5000000000000000", source: "glm" }),
    })
    assert.equal(dep.status, 200)
    const depJson = (await dep.json()) as any
    assert.equal(depJson.balance.balanceWei, "5000000000000000")

    // Replay DLQ window
    const replay = await fetch(`${base}/v1/dlq/replay`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        since: new Date(Date.now() - 60_000).toISOString(),
        until: new Date(Date.now() + 60_000).toISOString(),
      }),
    })
    assert.equal(replay.status, 200)
    const rJson = (await replay.json()) as any
    assert.equal(rJson.queued, 1)
  } finally {
    server.close()
  }
})
