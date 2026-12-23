import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { parseEther, type Hex } from "viem"
import { diffConfig, validateOpenTriggerConfig } from "../src/config"
import { selectFairBatch } from "../src/coord/fair-queue"
import { OnChainHrwCoordinator, rendezvousRank, shouldClaimAtBlock } from "../src/coord/onchain-hrw"
import { MonitorEngine } from "../src/engine/monitor"
import type { MonitorDefinitionV2, MonitorEntity, WorkflowEntity } from "../src/schema-v2"

const execFileAsync = promisify(execFile)

test("opentrigger.json validator enforces refs, refuses env secrets on public workers & plaintext Slack URLs", () => {
  const valid = {
    version: 2,
    app: "my-protocol",
    destinations: {
      "ops-hook": { type: "webhook.http", url: "https://example.com/hook" },
      "tg-founder": { type: "notify.telegram", chat: { type: "sealed", worker: `0x${"aa".repeat(20)}`, value: "sealed:v2:abc" } },
    },
    workflows: [
      {
        slug: "renew-core",
        name: "Renew Core",
        version: 1,
        trigger: { kind: "collection.expiring", where: "app = 'my-protocol'", leadBlocks: 1800 },
        entryStepId: "act",
        steps: { act: { kind: "action", action: "webhook.http", destination: "ops-hook" } },
      },
    ],
    monitors: [
      {
        slug: "del-alert",
        name: "Deletion Spike",
        severity: "critical",
        watch: { kind: "monitor.anomaly", event: "EntityDeleted", threshold: 5, windowBlocks: 100 },
        notify: ["tg-founder"],
        workflowRef: "renew-core",
      },
    ],
  }
  assert.equal(validateOpenTriggerConfig(valid, { mode: "public" }).ok, true)

  // Public mode rejects env-backed destinations used by worker: "any".
  const envOnPublic = {
    ...valid,
    destinations: { "ops-hook": { type: "webhook.http", url: { type: "env", value: "SECRET_HOOK" } } },
    monitors: [],
  }
  const r1 = validateOpenTriggerConfig(envOnPublic, { mode: "public" })
  assert.equal(r1.ok, false)
  if (!r1.ok) assert.ok(r1.errors.some((e) => /env-backed/.test(e)))
  assert.equal(validateOpenTriggerConfig(envOnPublic, { mode: "local" }).ok, true)

  // Rejects plaintext Slack webhook URL in public mode & dangling refs.
  const badSlack = {
    version: 2,
    app: "a",
    destinations: { slack: { type: "notify.slack", url: "https://hooks.slack.com/services/T1/B1/SECRET" } },
    monitors: [{ slug: "m1", name: "M1", severity: "info", watch: { kind: "webhook.inbound" }, notify: ["missing"], workflowRef: "nope" }],
  }
  const r2 = validateOpenTriggerConfig(badSlack, { mode: "public" })
  assert.equal(r2.ok, false)
  if (!r2.ok) {
    assert.ok(r2.errors.some((e) => /plaintext secret-looking URL/.test(e)))
    assert.ok(r2.errors.some((e) => /unknown destination "missing"/.test(e)))
    assert.ok(r2.errors.some((e) => /unknown workflowRef "nope"/.test(e)))
  }
})

test("diffConfig accurately classifies create, update, unchanged, and orphan entries", () => {
  const wfBase = {
    slug: "wf-a",
    name: "WF A",
    version: 1,
    trigger: { kind: "webhook.inbound" as const },
    entryStepId: "s1",
    steps: { s1: { kind: "action" as const, action: "arkiv.receipt" as const } },
  }
  const liveWfs: WorkflowEntity[] = [
    { ...wfBase, key: `0x${"01".repeat(32)}` as Hex, creator: `0x${"c1".repeat(20)}` as Hex, owner: `0x${"c1".repeat(20)}` as Hex, createdAt: 1n, expiresAt: 999n, v: 2 },
    { ...wfBase, slug: "wf-orphan", key: `0x${"02".repeat(32)}` as Hex, creator: `0x${"c1".repeat(20)}` as Hex, owner: `0x${"c1".repeat(20)}` as Hex, createdAt: 1n, expiresAt: 999n, v: 2 },
  ]
  const liveMons: MonitorEntity[] = []
  const diff = diffConfig(
    {
      version: 2,
      app: "a",
      workflows: [wfBase, { ...wfBase, slug: "wf-new" }],
      monitors: [{ slug: "m-new", name: "M New", severity: "warning", watch: { kind: "webhook.inbound" } }],
    },
    liveWfs,
    liveMons,
  )
  assert.equal(diff.workflows.find((d) => d.slug === "wf-a")?.op, "unchanged")
  assert.equal(diff.workflows.find((d) => d.slug === "wf-new")?.op, "create")
  assert.equal(diff.workflows.find((d) => d.slug === "wf-orphan")?.op, "orphan")
  assert.equal(diff.monitors.find((d) => d.slug === "m-new")?.op, "create")
})

test("MonitorEngine handles collection.expiring, anomaly + digest, heartbeat dead-man switch, and wallet alerts", () => {
  let now = 1_000_000
  const mon = new MonitorEngine({ now: () => now })

  // 1. collection.expiring + cooldown.
  const collDef: MonitorDefinitionV2 = {
    slug: "coll",
    name: "Sessions",
    severity: "warning",
    cooldownSec: 60,
    watch: { kind: "collection.expiring", where: "app = 'x'", leadBlocks: 100 },
  }
  const e1 = { key: `0x${"01".repeat(32)}` as Hex, expiresAt: 550n }
  const e2 = { key: `0x${"02".repeat(32)}` as Hex, expiresAt: 900n }
  assert.equal(mon.evaluateCollectionExpiring(collDef, [e1, e2], 500n).length, 1)
  assert.equal(mon.evaluateCollectionExpiring(collDef, [e1, e2], 500n).length, 0, "cooldown suppresses repeat")

  // 2. Anomaly + digest flush.
  const anomDef: MonitorDefinitionV2 = {
    slug: "anom",
    name: "Delete Burst",
    severity: "critical",
    watch: { kind: "monitor.anomaly", event: "EntityDeleted", threshold: 3, windowBlocks: 50 },
    digest: { windowSec: 30, maxBatch: 10 },
  }
  mon.recordEvent({ event: "EntityDeleted", block: 480n, data: {} })
  mon.recordEvent({ event: "EntityDeleted", block: 490n, data: {} })
  assert.equal(mon.evaluateAnomaly(anomDef, 500n), undefined)
  mon.recordEvent({ event: "EntityDeleted", block: 500n, data: {} })
  const hit = mon.evaluateAnomaly(anomDef, 500n)!
  assert.equal(hit.data.count, 3)
  assert.equal(mon.bufferForDigest(anomDef, hit), undefined, "buffered until digest window elapses")
  now += 31_000
  const flushed = mon.flushDigests()
  assert.equal(flushed.length, 1)
  assert.equal(flushed[0].data.digest, true)

  // 3. Heartbeat dead-man's switch.
  const hbDef: MonitorDefinitionV2 = {
    slug: "hb",
    name: "Indexer Pulse",
    severity: "critical",
    watch: { kind: "monitor.heartbeat", where: "kind = 'pulse'", expectedWithinBlocks: 100 },
  }
  mon.recordHeartbeat("hb", 400n)
  assert.equal(mon.evaluateHeartbeat(hbDef, 450n), undefined)
  assert.ok(mon.evaluateHeartbeat(hbDef, 500n))

  // 4. Wallet low-GLM balance monitor.
  const addr = `0x${"aa".repeat(20)}` as Hex
  const wDef: MonitorDefinitionV2 = {
    slug: "wallet",
    name: "Low GLM",
    severity: "warning",
    watch: { kind: "monitor.wallet", addresses: [addr], minBalanceGlm: "1.0", checkEveryBlocks: 50 },
  }
  assert.equal(mon.evaluateWallet(wDef, { [addr]: parseEther("1.5") }, 500n).length, 0)
  assert.equal(mon.evaluateWallet(wDef, { [addr]: parseEther("0.4") }, 500n).length, 1)
})

test("Rendezvous HRW staggered claiming + OnChainHrwCoordinator + Weighted Fair Queuing", async () => {
  const wA = `0x${"a1".repeat(20)}` as Hex
  const wB = `0x${"b2".repeat(20)}` as Hex
  const wC = `0x${"c3".repeat(20)}` as Hex
  const ruleKey = `0x${"99".repeat(32)}` as Hex
  const deadline = 1_000n
  const peers = [wA, wB, wC]

  // All workers agree on the exact same permutation of ranks.
  const ranks = peers.map((w) => rendezvousRank(w, ruleKey, deadline, peers))
  assert.deepEqual([...ranks].sort(), [0, 1, 2])
  const primary = peers[ranks.indexOf(0)]
  const backup = peers[ranks.indexOf(1)]
  const third = peers[ranks.indexOf(2)]

  // Primary claims at T-8; Backup waits silently until T-3; Third waits until T.
  assert.equal(shouldClaimAtBlock(0, 991n, deadline), false)
  assert.equal(shouldClaimAtBlock(0, 992n, deadline), true)
  assert.equal(shouldClaimAtBlock(1, 992n, deadline), false)
  assert.equal(shouldClaimAtBlock(1, 997n, deadline), true)
  assert.equal(shouldClaimAtBlock(2, 999n, deadline), false)
  assert.equal(shouldClaimAtBlock(2, 1000n, deadline), true)

  const claimedByBackup: Hex[] = []
  const backupCoord = new OnChainHrwCoordinator({
    workerAddress: backup,
    onlineWorkers: () => [primary, backup, third],
    fetchClaimsFor: async () => new Map(),
    submitClaim: async (k) => {
      claimedByBackup.push(k)
      return `0x${"ee".repeat(32)}` as Hex
    },
  })
  // At T-8, backup does NOT submit a redundant claim!
  assert.equal((await backupCoord.acquire([{ key: ruleKey, creator: wA, deadline }], 992n)).length, 0)
  // At T-3 with no primary claim visible, backup takes over cleanly.
  assert.equal((await backupCoord.acquire([{ key: ruleKey, creator: wA, deadline }], 997n)).length, 1)
  assert.deepEqual(claimedByBackup, [ruleKey])

  // Weighted Fair Queuing: spammer with 100 rules cannot starve two small creators inside batch of 6.
  const spam = Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, creator: "0xspam" }))
  const alice = [{ id: "a0", creator: "0xalice" }, { id: "a1", creator: "0xalice" }]
  const bob = [{ id: "b0", creator: "0xbob" }]
  const batch = selectFairBatch([...spam, ...alice, ...bob], (x) => x.creator, 6)
  assert.equal(batch.length, 6)
  assert.ok(batch.some((x) => x.creator === "0xalice"))
  assert.ok(batch.some((x) => x.creator === "0xbob"))
})

test("CLI validate command verifies opentrigger.json and exits non-zero on errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ot-cli-"))
  try {
    const validFile = join(dir, "valid.json")
    writeFileSync(
      validFile,
      JSON.stringify({
        version: 2,
        app: "cli-test",
        workflows: [
          {
            slug: "wf1",
            name: "WF 1",
            version: 1,
            trigger: { kind: "webhook.inbound" },
            entryStepId: "s1",
            steps: { s1: { kind: "action", action: "arkiv.receipt" } },
          },
        ],
      }),
    )
    const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", "src/cli.ts", "validate", validFile])
    assert.match(stdout, /OK .*1 workflows/)

    const badFile = join(dir, "bad.json")
    writeFileSync(badFile, JSON.stringify({ version: 1, app: "x" }))
    await assert.rejects(() => execFileAsync(process.execPath, ["--import", "tsx", "src/cli.ts", "validate", badFile]))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
