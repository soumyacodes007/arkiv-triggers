import assert from "node:assert/strict"
import { test } from "node:test"
import type { Hex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { runArchiveCold } from "../src/engine/archive"
import { WorkflowEngine } from "../src/engine/dag"
import { ExprError, evaluateExpr, renderTemplate, validateExpr } from "../src/engine/expr"
import { WaitpointManager, approvalMessage } from "../src/engine/waitpoints"
import { SchemaError, checkAttributes, ruleToCreate, parseRule } from "../src/schema"
import {
  type WorkflowDefinitionV2,
  monitorToCreate,
  normalizeRuleToWorkflow,
  parseMonitor,
  parseReceiptV2,
  parseRun,
  parseWaitpoint,
  parseWorkflow,
  receiptV2ToCreate,
  runToCreate,
  validateWorkflow,
  waitpointToCreate,
  workflowToCreate,
} from "../src/schema-v2"

const KEY32 = `0x${"ab".repeat(32)}` as Hex
const WF_KEY = `0x${"11".repeat(32)}` as Hex
const CREATOR = `0x${"c1".repeat(20)}` as Hex
const WORKER = `0x${"f7".repeat(20)}` as Hex

function asQueried(p: { values: Record<string, any> }, extra: { key?: Hex; creator?: Hex; createdAt?: bigint; expiresAt?: bigint } = {}) {
  return {
    $key: extra.key ?? KEY32,
    $creator: extra.creator ?? CREATOR,
    $owner: extra.creator ?? CREATOR,
    $createdAt: extra.createdAt ?? 100n,
    $expiresAt: extra.expiresAt ?? 5_000n,
    $attributes: p.values,
  }
}

test("Schema v2 entities round-trip cleanly with lowercase attributes", () => {
  const wfDef: WorkflowDefinitionV2 = {
    slug: "oracle-keepalive",
    name: "Oracle Keep-Alive",
    app: "oracle",
    version: 3,
    trigger: { kind: "collection.expiring", where: "app = 'oracle'", leadBlocks: 1800 },
    entryStepId: "check",
    shadow: true,
    receiptMode: "signed",
    steps: {
      check: { kind: "condition", expr: { path: "trigger.tier", op: "eq", value: "core" }, thenStep: "ext", elseStep: "log" },
      ext: { kind: "action", action: "arkiv.extend", params: { days: 30 } },
      log: { kind: "action", action: "arkiv.receipt" },
    },
  }
  const wfParams = workflowToCreate(wfDef)
  checkAttributes(wfParams.values as any)
  const wf = parseWorkflow(asQueried(wfParams, { key: WF_KEY }))!
  assert.equal(wf.slug, "oracle-keepalive")
  assert.equal(wf.version, 3)
  assert.equal(wf.shadow, true)
  assert.equal(wf.receiptMode, "signed")
  assert.equal(wf.entryStepId, "check")

  const monParams = monitorToCreate({
    slug: "del-spike",
    name: "Deletion Spike",
    app: "oracle",
    severity: "critical",
    watch: { kind: "monitor.anomaly", event: "EntityDeleted", threshold: 10, windowBlocks: 100 },
    notify: ["ops-discord"],
  })
  checkAttributes(monParams.values as any)
  const mon = parseMonitor(asQueried(monParams))!
  assert.equal(mon.severity, "critical")
  assert.equal(mon.watch.kind, "monitor.anomaly")

  const runParams = runToCreate({ workflow: WF_KEY, ruleCreator: CREATOR, status: "waiting", stepId: "wait1", source: "cli", startedAt: 500n, data: { x: 1 } })
  checkAttributes(runParams.values as any)
  const run = parseRun(asQueried(runParams))!
  assert.equal(run.status, "waiting")
  assert.equal(run.source, "cli")
  assert.deepEqual(run.data, { x: 1 })

  const wpParams = waitpointToCreate({ runId: "run-1", workflow: WF_KEY, stepId: "wait1", kind: "entity", target: KEY32, worker: WORKER, timeoutBlock: 900n })
  checkAttributes(wpParams.values as any)
  const wp = parseWaitpoint(asQueried(wpParams))!
  assert.equal(wp.kind, "entity")
  assert.equal(wp.runId, "run-1")

  const rcParams = receiptV2ToCreate({
    workflow: WF_KEY,
    ruleCreator: CREATOR,
    runId: "run-1",
    stepId: "ext",
    action: "arkiv.extend",
    status: "shadow",
    source: "schedule",
    deadline: 500n,
    firedAt: 501n,
    result: { simulated: true },
    reason: "shadow mode",
  })
  checkAttributes(rcParams.values as any)
  const rc = parseReceiptV2(asQueried(rcParams, { creator: WORKER }))!
  assert.equal(rc.status, "shadow")
  assert.equal(rc.worker, WORKER)
  assert.equal(rc.stepId, "ext")
})

test("validateWorkflow rejects DAG cycles, dangling refs, and plaintext telegram chats", () => {
  assert.throws(
    () =>
      validateWorkflow({
        slug: "cyclic",
        name: "Cycle",
        version: 1,
        trigger: { kind: "webhook.inbound" },
        entryStepId: "a",
        steps: {
          a: { kind: "action", action: "arkiv.receipt", next: "b" },
          b: { kind: "action", action: "arkiv.receipt", next: "a" },
        },
      }),
    /cycle/i,
  )
  assert.throws(
    () =>
      validateWorkflow({
        slug: "dangling",
        name: "Dangling",
        version: 1,
        trigger: { kind: "webhook.inbound" },
        entryStepId: "a",
        steps: { a: { kind: "action", action: "arkiv.receipt", next: "missing" } },
      }),
    /unknown step/,
  )
  assert.throws(
    () =>
      validateWorkflow({
        slug: "plain-tg",
        name: "Plain TG",
        version: 1,
        trigger: { kind: "webhook.inbound" },
        entryStepId: "a",
        steps: { a: { kind: "action", action: "notify.telegram", params: { chat: "123456" } } },
      }),
    SchemaError,
  )
})

test("normalizeRuleToWorkflow converts legacy v1 trg.rule losslessly", () => {
  const p = ruleToCreate({ name: "Legacy Hook", trigger: { on: "block", fireAt: 1000n }, action: "webhook", url: "https://example.com/hook" })
  const r = parseRule(asQueried(p))!
  const wf = normalizeRuleToWorkflow(r)
  assert.equal(wf.v, 1)
  assert.equal(wf.trigger.kind, "schedule.block")
  assert.equal(wf.steps.act.kind, "action")
  if (wf.steps.act.kind === "action") assert.equal(wf.steps.act.action, "webhook.http")
})

test("Expression engine enforces operators, prototype safety, ReDoS protection, and template byte caps", () => {
  const ctx = { trigger: { tier: "core", count: 12n, tags: ["vip", "prod"], name: "oracle-1" } }
  assert.equal(evaluateExpr({ all: [{ path: "trigger.tier", op: "eq", value: "core" }, { path: "trigger.count", op: "gt", value: 10 }] }, ctx), true)
  assert.equal(evaluateExpr({ path: "trigger.tags", op: "contains", value: "vip" }, ctx), true)
  assert.equal(evaluateExpr({ path: "trigger.tier", op: "in", value: ["core", "gold"] }, ctx), true)
  assert.equal(evaluateExpr({ path: "trigger.name", op: "matches", value: "^oracle-\\d+$" }, ctx), true)
  assert.equal(evaluateExpr({ not: { path: "trigger.missing", op: "exists" } }, ctx), true)

  // Prototype pollution blocked.
  assert.throws(() => validateExpr({ path: "trigger.__proto__.polluted", op: "exists" }), ExprError)
  // ReDoS nested quantifier blocked.
  assert.throws(() => validateExpr({ path: "trigger.name", op: "matches", value: "(a+)+$" }), ExprError)
  // Deep AST blocked.
  let deep: any = { path: "a", op: "exists" }
  for (let i = 0; i < 12; i++) deep = { not: deep }
  assert.throws(() => validateExpr(deep), /depth/)

  assert.equal(renderTemplate("tier={{trigger.tier}} count={{trigger.count}}", ctx), "tier=core count=12")
  assert.throws(() => renderTemplate("{{trigger.name}}", ctx, 4), /bytes limit/)
})

test("WorkflowEngine runs switch, parallel, batch.map, saga compensation, depth limit, and shadow mode", async () => {
  const log: string[] = []
  const engine = new WorkflowEngine({
    executeAction: async ({ stepId, action, params }) => {
      log.push(`${stepId}:${action}`)
      if (params.fail) return { ok: false, error: "boom" }
      return { ok: true, output: { stepId, item: params.item } }
    },
  })

  // 1. Switch + Parallel (all) + Saga compensation on trailing failure.
  const wf: WorkflowDefinitionV2 = {
    slug: "saga-flow",
    name: "Saga Flow",
    version: 1,
    trigger: { kind: "webhook.inbound" },
    entryStepId: "route",
    steps: {
      route: { kind: "switch", path: "trigger.kind", cases: { critical: "step1" }, defaultStep: "noop" },
      noop: { kind: "action", action: "arkiv.receipt" },
      step1: { kind: "action", action: "arkiv.extend", compensateStepId: "undo1", next: "fan" },
      undo1: { kind: "action", action: "notify.discord" },
      fan: { kind: "parallel", branches: [["p1"], ["p2"]], join: "all", next: "boom" },
      p1: { kind: "action", action: "archive.cold" },
      p2: { kind: "action", action: "arkiv.receipt" },
      boom: { kind: "action", action: "webhook.http", params: { fail: true } },
    },
  }
  const run = await engine.execute(wf, WF_KEY, { kind: "critical" })
  assert.equal(run.status, "compensated")
  assert.ok(log.includes("step1:arkiv.extend"))
  assert.ok(log.includes("p1:archive.cold"))
  assert.ok(log.includes("p2:arkiv.receipt"))
  assert.ok(log.includes("boom:webhook.http"))
  assert.ok(log.includes("undo1:notify.discord"), "compensation ran after downstream failure")

  // 2. Shadow mode executes zero side effects.
  log.length = 0
  const shadowRun = await engine.execute(wf, WF_KEY, { kind: "critical" }, { shadow: true })
  assert.equal(shadowRun.status, "shadow")
  assert.deepEqual(log, [], "shadow mode never executes real action handlers")

  // 3. Batch.map honors bounded concurrency and maxItems.
  const mapRun = await engine.execute(
    {
      slug: "map-wf",
      name: "Map",
      version: 1,
      trigger: { kind: "webhook.inbound" },
      entryStepId: "mapper",
      steps: {
        mapper: { kind: "batch.map", itemsPath: "trigger.items", stepId: "work", maxItems: 3, concurrency: 2 },
        work: { kind: "action", action: "arkiv.receipt", params: { item: "{{item}}" } },
      },
    },
    WF_KEY,
    { items: ["a", "b", "c", "d", "e"] },
  )
  assert.equal(mapRun.status, "completed")
  assert.equal(mapRun.stepOutputs.mapper.total, 3)
  assert.equal(mapRun.stepOutputs.mapper.succeeded, 3)

  // 4. Recursion depth guard.
  const tooDeep = await engine.execute(wf, WF_KEY, { kind: "critical" }, { depth: 4 })
  assert.equal(tooDeep.status, "failed")
})

test("WorkflowEngine debounce buffers bursts and cooldown suppresses duplicates", async () => {
  let now = 1_000_000
  let execCount = 0
  const engine = new WorkflowEngine({
    now: () => now,
    executeAction: async () => {
      execCount++
      return { ok: true }
    },
  })
  const cdWf: WorkflowDefinitionV2 = {
    slug: "cd-wf",
    name: "Cooldown",
    version: 1,
    trigger: { kind: "webhook.inbound" },
    entryStepId: "cd",
    steps: {
      cd: { kind: "cooldown", windowSec: 60, dedupeKeyPath: "trigger.entity", next: "act" },
      act: { kind: "action", action: "arkiv.receipt" },
    },
  }
  assert.equal((await engine.execute(cdWf, WF_KEY, { entity: "0x1" })).status, "completed")
  assert.equal((await engine.execute(cdWf, WF_KEY, { entity: "0x1" })).status, "skipped")
  now += 61_000
  assert.equal((await engine.execute(cdWf, WF_KEY, { entity: "0x1" })).status, "completed")
  assert.equal(execCount, 2)

  const dbWf: WorkflowDefinitionV2 = {
    slug: "db-wf",
    name: "Debounce",
    version: 1,
    trigger: { kind: "webhook.inbound" },
    entryStepId: "deb",
    steps: {
      deb: { kind: "debounce", windowSec: 30, maxBatch: 3, next: "act" },
      act: { kind: "action", action: "notify.discord" },
    },
  }
  assert.equal((await engine.execute(dbWf, WF_KEY, { n: 1 })).status, "waiting")
  assert.equal((await engine.execute(dbWf, WF_KEY, { n: 2 })).status, "waiting")
  const flushed = await engine.execute(dbWf, WF_KEY, { n: 3 })
  assert.equal(flushed.status, "completed")
  assert.equal(flushed.stepOutputs.deb.count, 3)
})

test("WaitpointManager handles entity TTL timeout, 2-of-3 quorum, and EIP-191 approvals", async () => {
  const wm = new WaitpointManager()
  const a1 = privateKeyToAccount(generatePrivateKey())
  const a2 = privateKeyToAccount(generatePrivateKey())
  const stranger = privateKeyToAccount(generatePrivateKey())

  // Entity waitpoint match & TTL timeout.
  const { state: eWp } = wm.create(
    "w1",
    { kind: "wait.entity", target: KEY32, where: { path: "status", op: "eq", value: "synced" }, timeoutBlocks: 50, onMatch: "ok", onTimeout: "alert" },
    { runId: "r1", workflowKey: WF_KEY, currentBlock: 100n, worker: WORKER },
  )
  assert.equal(eWp.expiresAt, 150n)
  assert.equal((await wm.evaluate(eWp, { currentBlock: 110n, getEntity: async () => ({ status: "syncing" }) })).status, "waiting")
  assert.deepEqual(
    await wm.evaluate(eWp, { currentBlock: 120n, getEntity: async () => ({ status: "synced" }) }),
    { status: "matched", nextStep: "ok", output: { entityKey: KEY32, matchedAtBlock: "120" } },
  )
  assert.equal((await wm.evaluate(eWp, { currentBlock: 150n, getEntity: async () => ({ status: "syncing" }) })).status, "timed_out")

  // 2-of-3 Quorum waitpoint.
  const t1 = `0x${"01".repeat(32)}` as Hex
  const t2 = `0x${"02".repeat(32)}` as Hex
  const t3 = `0x${"03".repeat(32)}` as Hex
  const { state: qWp } = wm.create(
    "q1",
    { kind: "wait.quorum", targets: [t1, t2, t3], where: { path: "ready", op: "eq", value: true }, required: 2, timeoutBlocks: 50, onMatch: "go" },
    { runId: "r2", workflowKey: WF_KEY, currentBlock: 100n, worker: WORKER },
  )
  const qRes = await wm.evaluate(qWp, {
    currentBlock: 105n,
    getEntity: async (k) => ({ ready: k === t1 || k === t3 }),
  })
  assert.equal(qRes.status, "matched")

  // EIP-191 Approval waitpoint (stranger rejected, 2-of-2 allowed approvers succeeds).
  const { state: apWp } = wm.create(
    "ap1",
    { kind: "wait.approval", approvers: [a1.address, a2.address], required: 2, timeoutBlocks: 50, onApprove: "ship" },
    { runId: "r3", workflowKey: WF_KEY, currentBlock: 100n, worker: WORKER },
  )
  const msg = approvalMessage({ runId: "r3", stepId: "ap1", workflowKey: WF_KEY })
  const sig1 = await a1.signMessage({ message: msg })
  const sig2 = await a2.signMessage({ message: msg })
  const sigBad = await stranger.signMessage({ message: msg })

  assert.equal((await wm.evaluate(apWp, { currentBlock: 105n, signatures: [{ signature: sig1 }, { signature: sigBad }] })).status, "waiting")
  const apRes = await wm.evaluate(apWp, { currentBlock: 105n, signatures: [{ signature: sig1 }, { signature: sig2 }] })
  assert.equal(apRes.status, "matched")
  if (apRes.status === "matched") assert.equal(apRes.nextStep, "ship")

  // Resume run from WorkflowEngine waiting state.
  const engine = new WorkflowEngine({ executeAction: async () => ({ ok: true, output: { done: true } }) })
  const wf: WorkflowDefinitionV2 = {
    slug: "ap-wf",
    name: "Approval WF",
    version: 1,
    trigger: { kind: "webhook.inbound" },
    entryStepId: "ap1",
    steps: {
      ap1: { kind: "wait.approval", approvers: [a1.address, a2.address], required: 2, timeoutBlocks: 50, onApprove: "ship" },
      ship: { kind: "action", action: "arkiv.receipt" },
    },
  }
  const paused = await engine.execute(wf, WF_KEY, {}, { currentBlock: 100n })
  assert.equal(paused.status, "waiting")
  const resumed = await engine.resume(wf, paused, apRes as any, 105n)
  assert.equal(resumed.status, "completed")
})

test("runArchiveCold creates deterministic JSON snapshot with SHA-256 checksum", async () => {
  let capturedSha = ""
  const res = await runArchiveCold({
    entityKey: KEY32,
    entity: { key: KEY32, expiresAt: 12345n, payload: new Uint8Array([1, 2, 3]) },
    block: 500n,
    provider: "ipfs",
    uploader: async ({ sha256 }) => {
      capturedSha = sha256
      return { uri: "ipfs://bafy123", cid: "bafy123" }
    },
  })
  assert.equal(res.uri, "ipfs://bafy123")
  assert.equal(res.cid, "bafy123")
  assert.equal(res.sha256, capturedSha)
  assert.ok(res.bytes > 0)
})
