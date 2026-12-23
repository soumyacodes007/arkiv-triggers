import assert from "node:assert/strict"
import { test } from "node:test"
import type { Hex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { OpenTriggerMcpServer } from "../packages/arkiv-triggers-mcp/src/server"
import { executeActionNode } from "../packages/n8n-nodes-arkiv-triggers/src/OpenTriggerAction.node.ts"
import { handleWebhookTrigger } from "../packages/n8n-nodes-arkiv-triggers/src/OpenTriggerTrigger.node.ts"
import { openSealedV2, sealKeyProviderFromRaw } from "../src/seal"
import { BoundedSet } from "../src/storage/lru"
import { WEBHOOK_HEADERS, signWebhook } from "../src/webhook"

const KEY32 = `0x${"ab".repeat(32)}` as Hex

test("OpenTriggerMcpServer supports initialize, resources, tools, gas estimates, and safety caps", async () => {
  const mcp = new OpenTriggerMcpServer({ maxExtendDays: 30, defaultMarginBps: 2000 })

  const init = await mcp.handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" })
  assert.equal((init?.result as any)?.serverInfo?.name, "arkiv-triggers-mcp")

  const tools = await mcp.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" })
  assert.equal((tools?.result as any)?.tools?.length, 6)

  const res = await mcp.handleRequest({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "opentrigger://schemas/v2" } })
  const schema = JSON.parse((res?.result as any).contents[0].text)
  assert.equal(schema.version, 2)
  assert.ok(schema.actions.includes("archive.cold"))

  // Keep-alive workflow within cap succeeds.
  const okKa = await mcp.handleRequest({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "create_keepalive_workflow", arguments: { slug: "agent-mem", where: "app = 'agent'", leadBlocks: 1800, extendDays: 14 } },
  })
  assert.equal((okKa?.result as any).isError, undefined)

  // Exceeding maxExtendDays fails cleanly.
  const badKa = await mcp.handleRequest({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "create_keepalive_workflow", arguments: { slug: "agent-mem", where: "app = 'agent'", leadBlocks: 1800, extendDays: 999 } },
  })
  assert.equal((badKa?.result as any).isError, true)

  // Plaintext secret in waitpoint callbackUrl refused.
  const badWp = await mcp.handleRequest({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "create_waitpoint_rule",
      arguments: { slug: "wp-1", target: KEY32, wherePath: "ready", whereValue: true, timeoutBlocks: 100, callbackUrl: "https://hooks.slack.com/services/T1/B1/SECRET" },
    },
  })
  assert.equal((badWp?.result as any).isError, true)

  // Gas estimator includes margin.
  const est = await mcp.handleRequest({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "estimate_workflow_gas", arguments: { actions: ["arkiv.extend"], runsPerDay: 10, receiptMode: "signed" } },
  })
  const estPayload = JSON.parse((est?.result as any).content[0].text)
  assert.ok(BigInt(estPayload.estimatedChargePerRunWei) > BigInt(estPayload.baseGasPerRunWei))
})

test("n8n OpenTrigger Trigger verifies v2 signatures, blocks replays, dedupes, and Action seals v2 AAD secrets", async () => {
  const worker = privateKeyToAccount(generatePrivateKey())
  const nowSec = 1_800_000_000
  const eventId = `0x${"ee".repeat(32)}`
  const rawBody = JSON.stringify({ event: eventId, action: "webhook" })
  const sig = await signWebhook(eventId, nowSec, rawBody, [worker])
  const headers = {
    [WEBHOOK_HEADERS.event]: eventId,
    [WEBHOOK_HEADERS.timestamp]: String(nowSec),
    [WEBHOOK_HEADERS.signature]: sig,
  }
  const seen = new BoundedSet<string>({ maxSize: 100 })

  const first = await handleWebhookTrigger({ rawBody, headers, trustedWorkers: [worker.address], nowSec, seenEvents: seen })
  assert.equal(first.accepted, true)
  if (first.accepted) assert.equal(first.duplicate, false)

  const second = await handleWebhookTrigger({ rawBody, headers, trustedWorkers: [worker.address], nowSec, seenEvents: seen })
  assert.equal(second.accepted, true)
  if (second.accepted) assert.equal(second.duplicate, true)

  const replay = await handleWebhookTrigger({ rawBody, headers, trustedWorkers: [worker.address], nowSec: nowSec + 500 })
  assert.equal(replay.accepted, false)
  if (!replay.accepted) assert.equal(replay.status, 401)

  // Action node: sealSecret produces valid sealed:v2 AAD ciphertext.
  const sealPriv = generatePrivateKey()
  const provider = sealKeyProviderFromRaw(sealPriv)
  const aad = { creator: worker.address, worker: worker.address, field: "chat" }
  const out = (await executeActionNode("sealSecret", { plaintext: "998877", workerSealKey: provider.publicKey, aad })) as { sealed: string }
  assert.ok(out.sealed.startsWith("sealed:v2:"))
  assert.equal(openSealedV2(out.sealed, provider, aad), "998877")
})
