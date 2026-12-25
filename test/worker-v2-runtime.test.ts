import assert from "node:assert/strict"
import test from "node:test"
import { type Hex, bytesToHex, encodeAbiParameters, encodeEventTopics, parseAbi, stringToHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import {
  ARKIV_EVENTS_ADDRESS,
  AwsKmsSigner,
  TYPES_V2,
  sealKeyProviderFromRaw,
  verifyMerkleProof,
} from "../src/index"
import { startWorker } from "../src/worker"

const ENTITY_CREATED_ABI = parseAbi([
  "event EntityCreated(bytes32 indexed entityKey, address indexed owner, uint64 expiresAt, uint8 creationFlags)",
])

const WORKER_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex
const WORKER_ACCT = privateKeyToAccount(WORKER_PK)
const SEAL_SECRET = "0x7777777777777777777777777777777777777777777777777777777777777777" as Hex
const CREATOR = "0x1111111111111111111111111111111111111111" as Hex
const WF_KEY = `0x${"12".repeat(32)}` as Hex
const MON_KEY = `0x${"34".repeat(32)}` as Hex

function encodeDerInt(value: bigint): number[] {
  let hex = value.toString(16)
  if (hex.length % 2 === 1) hex = "0" + hex
  const bytes = Array.from(Buffer.from(hex, "hex"))
  if (bytes[0]! & 0x80) bytes.unshift(0x00)
  return [0x02, bytes.length, ...bytes]
}

function encodeDerSig(r: bigint, s: bigint): Uint8Array {
  const body = [...encodeDerInt(r), ...encodeDerInt(s)]
  return new Uint8Array([0x30, body.length, ...body])
}

function makeMockArkivFetch(entities: {
  workflows?: any[]
  monitors?: any[]
  head?: bigint
}) {
  const head = entities.head ?? 500n
  const submitted: { method: string; params: any }[] = []
  let txSeq = 0
  const txHashBySeq = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex

  const mockFetch: typeof fetch = async (_url, init) => {
    const raw = JSON.parse(String(init?.body ?? "{}"))
    const reqs = Array.isArray(raw) ? raw : [raw]
    const handleOne = (r: any) => {
      const m = r.method
      if (m === "eth_blockNumber") return { jsonrpc: "2.0", id: r.id, result: `0x${head.toString(16)}` }
      if (m === "eth_getBlockByNumber") {
        return {
          jsonrpc: "2.0",
          id: r.id,
          result: {
            number: `0x${head.toString(16)}`,
            hash: `0x${"11".repeat(32)}`,
            timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
            baseFeePerGas: "0x3b9aca00",
          },
        }
      }
      if (m === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: `0x${(7794095).toString(16)}` }
      if (m === "eth_getBalance") return { jsonrpc: "2.0", id: r.id, result: "0x100" } // tiny balance triggers monitor.wallet
      if (m === "eth_getTransactionCount") return { jsonrpc: "2.0", id: r.id, result: `0x${txSeq.toString(16)}` }
      if (m === "eth_gasPrice" || m === "eth_maxPriorityFeePerGas") return { jsonrpc: "2.0", id: r.id, result: "0x3b9aca00" }
      if (m === "eth_estimateGas") return { jsonrpc: "2.0", id: r.id, result: "0x186a0" }
      if (m === "eth_feeHistory") {
        return { jsonrpc: "2.0", id: r.id, result: { oldestBlock: "0x1", baseFeePerGas: ["0x3b9aca00", "0x3b9aca00"], gasUsedRatio: [0.1], reward: [["0x3b9aca00"]] } }
      }
      if (m === "eth_getLogs") return { jsonrpc: "2.0", id: r.id, result: [] }
      if (m === "eth_sendRawTransaction") {
        txSeq++
        const hash = txHashBySeq(txSeq)
        submitted.push({ method: m, params: r.params })
        return { jsonrpc: "2.0", id: r.id, result: hash }
      }
      if (m === "eth_getTransactionReceipt") {
        const hash = (r.params?.[0] ?? txHashBySeq(Math.max(1, txSeq))) as Hex
        const createdKey = `0x${(txSeq + 100).toString(16).padStart(64, "0")}` as Hex
        const topics = encodeEventTopics({
          abi: ENTITY_CREATED_ABI,
          eventName: "EntityCreated",
          args: { entityKey: createdKey, owner: WORKER_ACCT.address },
        })
        const data = encodeAbiParameters(
          [{ type: "uint64" }, { type: "uint8" }],
          [head + 500n, 0],
        )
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
            logs: [
              {
                address: ARKIV_EVENTS_ADDRESS,
                topics,
                data,
                blockNumber: `0x${head.toString(16)}`,
                blockHash: `0x${"11".repeat(32)}`,
                transactionHash: hash,
                transactionIndex: "0x0",
                logIndex: "0x0",
                removed: false,
              },
            ],
          },
        }
      }
      if (m === "arkiv_query" || m === "golembase_queryEntities" || m === "eth_call") {
        const q = String(r.params?.[0] ?? "")
        if (m === "eth_call") return { jsonrpc: "2.0", id: r.id, result: "0x" }
        const matched = q.includes(TYPES_V2.workflow)
          ? entities.workflows ?? []
          : q.includes(TYPES_V2.monitor)
            ? entities.monitors ?? []
            : []
        return { jsonrpc: "2.0", id: r.id, result: { data: matched, blockNumber: `0x${head.toString(16)}` } }
      }
      if (m === "arkiv_getBlockTiming") {
        return { jsonrpc: "2.0", id: r.id, result: { currentBlock: Number(head), currentBlockTime: Math.floor(Date.now() / 1000), duration: 2 } }
      }
      return { jsonrpc: "2.0", id: r.id, result: null }
    }
    const out = Array.isArray(raw) ? reqs.map(handleOne) : handleOne(raw)
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } })
  }

  return { mockFetch, submitted }
}

test("startWorker rejects remote KMS signer if sealKeyProvider is missing", async () => {
  const kms = AwsKmsSigner({
    address: WORKER_ACCT.address,
    keyId: "kms-test",
    signDigest: async ({ digest }) => {
      const sig = await WORKER_ACCT.sign!({ hash: bytesToHex(digest) })
      return encodeDerSig(BigInt(sig.slice(0, 66)), BigInt(`0x${sig.slice(66, 130)}`))
    },
  })

  await assert.rejects(
    () =>
      startWorker({
        signer: kms,
        rpcUrl: "http://127.0.0.1:8545",
      }),
    /`sealKeyProvider` is required/,
  )
})

test("startWorker executes v2 workflow + monitor + signed receipts + Merkle anchor with KMS signer", async () => {
  const wfPayload = {
    slug: "block-check",
    name: "Block Check",
    version: 1,
    trigger: { kind: "schedule.block", fireAt: "490", offsetBlocks: "0" },
    entryStepId: "gate",
    steps: {
      gate: {
        kind: "condition",
        expr: { path: "block", op: "eq", value: "500" },
        thenStep: "ok_step",
      },
      ok_step: {
        kind: "action",
        action: "arkiv.receipt",
        params: { message: "block reached" },
      },
    },
  }
  const monPayload = {
    slug: "low-gas",
    name: "Low Gas Alert",
    severity: "critical",
    watch: { kind: "monitor.wallet", addresses: [WORKER_ACCT.address], minBalanceGlm: "1", checkEveryBlocks: 1 },
  }

  const wfEntity = {
    key: WF_KEY,
    creator: CREATOR,
    owner: CREATOR,
    createdAt: `0x${(400n).toString(16)}`,
    expiresAt: `0x${(2000n).toString(16)}`,
    attributes: [
      { name: "type", type: "str", value: TYPES_V2.workflow },
      { name: "v", type: "i32", value: 2 },
      { name: "ver", type: "i32", value: 1 },
      { name: "app", type: "str", value: "arkiv-triggers" },
      { name: "slug", type: "str", value: "block-check" },
      { name: "trigkind", type: "str", value: "schedule.block" },
      { name: "fireat", type: "u64", value: "490" },
      { name: "worker", type: "str", value: "any" },
      { name: "paused", type: "i32", value: 0 },
      { name: "shadow", type: "i32", value: 0 },
      { name: "receiptmode", type: "str", value: "signed" },
      { name: "payload", type: "bytes", value: stringToHex(JSON.stringify(wfPayload)) },
    ],
  }

  const monEntity = {
    key: MON_KEY,
    creator: CREATOR,
    owner: CREATOR,
    createdAt: `0x${(400n).toString(16)}`,
    expiresAt: `0x${(2000n).toString(16)}`,
    attributes: [
      { name: "type", type: "str", value: TYPES_V2.monitor },
      { name: "v", type: "i32", value: 2 },
      { name: "app", type: "str", value: "arkiv-triggers" },
      { name: "slug", type: "str", value: "low-gas" },
      { name: "kind", type: "str", value: "monitor.wallet" },
      { name: "severity", type: "str", value: "critical" },
      { name: "paused", type: "i32", value: 0 },
      { name: "shadow", type: "i32", value: 0 },
      { name: "worker", type: "str", value: "any" },
      { name: "nextcheck", type: "u64", value: "0" },
      { name: "payload", type: "bytes", value: stringToHex(JSON.stringify(monPayload)) },
    ],
  }

  const { mockFetch, submitted } = makeMockArkivFetch({
    workflows: [wfEntity],
    monitors: [monEntity],
    head: 500n,
  })

  // Confirm KMS signer works cleanly without privateKey!
  const kmsSigner = AwsKmsSigner({
    address: WORKER_ACCT.address,
    keyId: "kms-prod",
    signDigest: async ({ digest }) => {
      const sig = await WORKER_ACCT.sign!({ hash: bytesToHex(digest) })
      return encodeDerSig(BigInt(sig.slice(0, 66)), BigInt(`0x${sig.slice(66, 130)}`))
    },
  })
  const sealProvider = sealKeyProviderFromRaw(SEAL_SECRET, { version: 2 })

  const worker = await startWorker({
    signer: kmsSigner,
    sealKeyProvider: sealProvider,
    mode: "any",
    enableV2: true,
    receiptMode: "signed",
    pollMs: 60_000,
    heartbeatMs: 60_000,
    rpcUrl: "https://mock-arkiv.local",
    fetch: mockFetch,
    log: () => {},
  })

  try {
    assert.equal(worker.address.toLowerCase(), WORKER_ACCT.address.toLowerCase())
    assert.equal(worker.sealKeyVer, 2)
    assert.equal(worker.ready(), true)
    assert.ok(submitted.length >= 1, "expected heartbeat tx signed via KMS")

    await worker.tick()
    const stats = worker.stats()
    assert.equal(stats.workflows, 1)
    assert.equal(stats.monitors, 1)
    assert.equal(stats.workflowRuns, 1)
    assert.equal(stats.monitorAlerts, 1)
    assert.equal(stats.signedReceipts, 2)

    const anchored = await worker.flushAnchors(true)
    assert.ok(anchored, "expected MerkleAnchorBatcher flush result")
    assert.equal(anchored.count, 2)
    for (const [leaf, proof] of anchored.proofsByHash) {
      assert.equal(verifyMerkleProof(leaf, proof, anchored.root), true)
    }
  } finally {
    await worker.stop()
  }
})
