import assert from "node:assert/strict"
import test from "node:test"
import { type AbiEvent, type Hex, encodeEventTopics, encodeAbiParameters, parseAbiItem } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import {
  EVM_CHAINS,
  EvmActionRelayer,
  EvmEventListener,
  fromAccountSigner,
  resolveEvmChain,
} from "../src/index"

const SUB_EVENT = parseAbiItem("event Subscribed(address indexed user, uint256 tier)") as AbiEvent
const TARGET_CONTRACT = "0x1111111111111111111111111111111111111111" as Hex
const USER_ADDR = "0x2222222222222222222222222222222222222222" as Hex
const SIGNER_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex

test("EvmEventListener enforces confirmation lag, chunks getLogs, decodes ABI, filters ExprNode, dedupes, and checkpoints", async () => {
  const checkpoints = new Map<string, bigint>()
  const calls: { fromBlock: bigint; toBlock: bigint }[] = []

  const topics = encodeEventTopics({ abi: [SUB_EVENT], eventName: "Subscribed", args: { user: USER_ADDR } })
  const dataTier2 = encodeAbiParameters([{ type: "uint256" }], [2n])
  const dataTier0 = encodeAbiParameters([{ type: "uint256" }], [0n])

  const logTier2 = {
    address: TARGET_CONTRACT,
    blockNumber: 102n,
    transactionHash: `0x${"aa".repeat(32)}` as Hex,
    logIndex: 1,
    topics,
    data: dataTier2,
  }
  const logTier0 = {
    address: TARGET_CONTRACT,
    blockNumber: 103n,
    transactionHash: `0x${"bb".repeat(32)}` as Hex,
    logIndex: 2,
    topics,
    data: dataTier0,
  }

  let head = 109n
  const listener = new EvmEventListener({
    chain: resolveEvmChain("base"),
    confirmationBlocks: 5, // safeHead = 104
    maxLogRangeBlocks: 2n,
    startBlock: 100n,
    storage: {
      getCheckpoint: (k) => checkpoints.get(k),
      setCheckpoint: (k, b) => void checkpoints.set(k, b),
    },
    reader: {
      getBlockNumber: async () => head,
      getLogs: async ({ fromBlock, toBlock }) => {
        calls.push({ fromBlock, toBlock })
        // Duplicate delivery of logTier2 on overlapping test response verifies dedupe.
        return [logTier2, logTier2, logTier0].filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
      },
    },
  })

  listener.addRule({
    id: "sub-pro",
    chainId: EVM_CHAINS.base.chainId,
    address: TARGET_CONTRACT,
    eventAbi: SUB_EVENT,
    where: { path: "event.tier", op: "gte", value: 1 },
  })

  const matched = await listener.pollOnce()
  assert.deepEqual(
    calls.map((c) => [c.fromBlock, c.toBlock]),
    [
      [100n, 101n],
      [102n, 103n],
      [104n, 104n],
    ],
  )
  assert.equal(matched.length, 1)
  assert.equal(matched[0]!.eventName, "Subscribed")
  assert.equal(String(matched[0]!.args.user).toLowerCase(), USER_ADDR.toLowerCase())
  assert.equal(matched[0]!.args.tier, 2n)
  assert.equal(checkpoints.get("evm:base"), 104n)

  // Subsequent poll at same head emits nothing.
  assert.equal((await listener.pollOnce()).length, 0)
})

test("EvmActionRelayer enforces allowlist, caps, simulation revert protection, dryRun, direct, and Safe relay", async () => {
  const ALLOWED_SELECTOR = "0x8456cb59" as Hex // pause()
  const OTHER_SELECTOR = "0x3f4ba83a" as Hex // unpause()
  const sent: any[] = []
  let shouldRevert = false

  const relayer = new EvmActionRelayer({
    allowlist: [
      {
        chainId: EVM_CHAINS.arbitrum.chainId,
        contract: TARGET_CONTRACT,
        selectors: [ALLOWED_SELECTOR],
        maxValueWei: 0n,
        maxGasLimit: 200_000n,
      },
    ],
    reader: {
      call: async () => {
        if (shouldRevert) throw new Error("execution reverted: already paused")
        return "0x"
      },
      estimateGas: async () => 65_000n,
    },
    wallet: {
      sendTransaction: async (tx) => {
        sent.push(tx)
        return `0x${"cc".repeat(32)}` as Hex
      },
    },
  })

  // Unlisted chain
  const badChain = await relayer.execute({ chainId: 1, to: TARGET_CONTRACT, data: ALLOWED_SELECTOR })
  assert.equal(badChain.ok, false)
  assert.match(badChain.error!, /CHAIN_NOT_ALLOWED/)

  // Unlisted contract
  const badTarget = await relayer.execute({ chainId: EVM_CHAINS.arbitrum.chainId, to: USER_ADDR, data: ALLOWED_SELECTOR })
  assert.equal(badTarget.ok, false)
  assert.match(badTarget.error!, /TARGET_NOT_ALLOWLISTED/)

  // Unlisted selector
  const badSel = await relayer.execute({ chainId: EVM_CHAINS.arbitrum.chainId, to: TARGET_CONTRACT, data: OTHER_SELECTOR })
  assert.equal(badSel.ok, false)
  assert.match(badSel.error!, /SELECTOR_NOT_ALLOWLISTED/)

  // Value over cap
  const badVal = await relayer.execute({
    chainId: EVM_CHAINS.arbitrum.chainId,
    to: TARGET_CONTRACT,
    data: ALLOWED_SELECTOR,
    valueWei: 1n,
  })
  assert.equal(badVal.ok, false)
  assert.match(badVal.error!, /VALUE_EXCEEDS_CAP/)

  // Gas over cap
  const badGas = await relayer.execute({
    chainId: EVM_CHAINS.arbitrum.chainId,
    to: TARGET_CONTRACT,
    data: ALLOWED_SELECTOR,
    gasLimit: 900_000n,
  })
  assert.equal(badGas.ok, false)
  assert.match(badGas.error!, /GAS_EXCEEDS_CAP/)

  // Simulation revert blocks broadcast
  shouldRevert = true
  const rev = await relayer.execute({ chainId: EVM_CHAINS.arbitrum.chainId, to: TARGET_CONTRACT, data: ALLOWED_SELECTOR })
  assert.equal(rev.ok, false)
  assert.match(rev.error!, /SIMULATION_REVERTED/)
  assert.equal(sent.length, 0)

  // Shadow dryRun skips broadcast
  shouldRevert = false
  const dry = await relayer.execute({
    chainId: EVM_CHAINS.arbitrum.chainId,
    to: TARGET_CONTRACT,
    data: ALLOWED_SELECTOR,
    dryRun: true,
  })
  assert.equal(dry.ok, true)
  assert.equal(dry.mode, "dry_run")
  assert.equal(dry.estimatedGas, 65_000n)
  assert.equal(sent.length, 0)

  // Direct send succeeds after simulation
  const ok = await relayer.execute({ chainId: EVM_CHAINS.arbitrum.chainId, to: TARGET_CONTRACT, data: ALLOWED_SELECTOR })
  assert.equal(ok.ok, true)
  assert.equal(ok.mode, "direct")
  assert.equal(ok.simulated, true)
  assert.equal(sent.length, 1)

  // Safe multisig proposal relay
  let postedBody: any
  const safeRelayer = new EvmActionRelayer({
    allowlist: [
      {
        chainId: EVM_CHAINS.base.chainId,
        contract: TARGET_CONTRACT,
        selectors: [ALLOWED_SELECTOR],
      },
    ],
    safe: {
      safeAddress: "0x3333333333333333333333333333333333333333" as Hex,
      serviceUrl: "https://safe-transaction-base.safe.global",
      signer: fromAccountSigner(privateKeyToAccount(SIGNER_PK)),
      fetch: async (_url, init) => {
        postedBody = JSON.parse(String(init?.body))
        return new Response("", { status: 201 })
      },
    },
  })
  const safeRes = await safeRelayer.execute({ chainId: EVM_CHAINS.base.chainId, to: TARGET_CONTRACT, data: ALLOWED_SELECTOR })
  assert.equal(safeRes.ok, true)
  assert.equal(safeRes.mode, "safe")
  assert.ok(safeRes.safeTxHash)
  assert.equal(postedBody.contractTransactionHash, safeRes.safeTxHash)
  assert.equal(postedBody.origin, "opentrigger")
})
