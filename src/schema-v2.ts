// On-chain Protocol Schema v2 (Wave 2 / v0.3):
//   - trg.workflow  (multi-step DAGs, guardrails, versioning, shadow mode)
//   - trg.monitor   (collection expiry, anomaly, heartbeat dead-man switch, wallet balance)
//   - trg.run       (durable workflow run cursor & status)
//   - trg.waitpoint (Arkiv TTL IS the waitpoint timeout!)
//   - trg.receipt   (v2 receipts with runid, stepid, source, shadow/timed_out/compensated statuses)
//
// Strictly browser-safe (zero node:* imports) and uses explicit `: Schema` annotations for clean DTS emit.

import {
  type CreateEntityParameters,
  ExpirationTime,
  MAX_STRING_BYTES,
  type Schema,
  bytes,
  defineSchema,
  i32,
  str,
  u64,
} from "@arkiv-network/sdk"
import { type Hex, hexToBytes } from "viem"
import { type ExprNode, validateExpr } from "./engine/expr"
import {
  BLOCK_SECONDS,
  LIFETIMES,
  type QueriedEntity,
  type Rule,
  SEALED_PREFIX,
  SEALED_V2_PREFIX,
  SchemaError,
  checkAttributes,
} from "./schema"

export const SCHEMA_V2_VERSION = 2
export const MAX_PAYLOAD_BYTES = 32_768
const DAY_BLOCKS = BigInt((24 * 3600) / BLOCK_SECONDS)
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
const HEX40 = /^0x[0-9a-fA-F]{40}$/
const HEX64 = /^0x[0-9a-fA-F]{64}$/
const SECRET_URL_RE = /(token|secret|key|password|sig)=|hooks\.slack\.com|discord(app)?\.com\/api\/webhooks/i

const enc = new TextEncoder()
const byteLen = (s: string) => enc.encode(s).length

export const TYPES_V2 = {
  workflow: "trg.workflow",
  monitor: "trg.monitor",
  run: "trg.run",
  waitpoint: "trg.waitpoint",
  receipt: "trg.receipt",
  claim: "trg.claim",
  worker: "trg.worker",
} as const

// ---- Arkiv SDK 1.0.1 Schemas (explicitly typed `: Schema` to prevent TS4023) -----------------

export const WorkflowSchema: Schema = defineSchema({
  type: str().indexed(),
  v: i32().indexed(),
  ver: i32().indexed(),
  app: str().indexed(),
  slug: str().indexed(),
  trigkind: str().indexed(),
  target: str().indexed().optional(),
  fireat: u64().indexed().optional(),
  worker: str().indexed(),
  paused: i32().indexed(),
  shadow: i32().indexed(),
  receiptmode: str().indexed(),
  payload: bytes(),
})

export const MonitorSchema: Schema = defineSchema({
  type: str().indexed(),
  v: i32().indexed(),
  app: str().indexed(),
  slug: str().indexed(),
  kind: str().indexed(),
  severity: str().indexed(),
  paused: i32().indexed(),
  shadow: i32().indexed(),
  worker: str().indexed(),
  nextcheck: u64().indexed(),
  payload: bytes(),
})

export const RunSchema: Schema = defineSchema({
  type: str().indexed(),
  v: i32().indexed(),
  workflow: str().indexed(),
  rulecreator: str().indexed(),
  status: str().indexed(),
  stepid: str().indexed(),
  source: str().indexed(),
  startedat: u64().indexed(),
  payload: bytes(),
})

export const WaitpointSchema: Schema = defineSchema({
  type: str().indexed(),
  v: i32().indexed(),
  runid: str().indexed(),
  workflow: str().indexed(),
  stepid: str().indexed(),
  kind: str().indexed(),
  status: str().indexed(),
  target: str().indexed().optional(),
  worker: str().indexed(),
  payload: bytes(),
})

export const ReceiptV2Schema: Schema = defineSchema({
  type: str().indexed(),
  v: i32().indexed(),
  workflow: str().indexed(),
  rulecreator: str().indexed(),
  runid: str().indexed(),
  stepid: str().indexed(),
  action: str().indexed(),
  status: str().indexed(),
  source: str().indexed(),
  deadline: u64().indexed(),
  firedat: u64().indexed(),
  payload: bytes(),
})

// ---- Core Enums & Primitive AST -------------------------------------------------------------

export type ReceiptMode = "onchain" | "signed"
export type TriggerSource = "sdk" | "dashboard" | "cli" | "mcp" | "schedule" | "event" | "poll" | "recovery" | "manual"
export type MonitorSeverity = "info" | "warning" | "critical"

export type RunStatus =
  | "queued"
  | "executing"
  | "waiting"
  | "retrying"
  | "compensating"
  | "compensated"
  | "timed_out"
  | "completed"
  | "failed"
  | "skipped"
  | "shadow"

export type ReceiptV2Status = "ok" | "failed" | "skipped" | "shadow" | "timed_out" | "compensated"

export type TriggerSpec =
  | { kind: "entity.expiring"; target: Hex; offsetBlocks?: string }
  | { kind: "collection.expiring"; where: string; leadBlocks: number; filter?: ExprNode }
  | { kind: "entity.created"; where: string; filter?: ExprNode }
  | { kind: "entity.updated"; where: string; filter?: ExprNode }
  | { kind: "entity.deleted"; where: string; filter?: ExprNode }
  | { kind: "entity.transferred"; where: string; filter?: ExprNode }
  | { kind: "schedule.block"; fireAt: string; offsetBlocks?: string }
  | { kind: "schedule.recurring"; everyBlocks: number; cron?: string }
  | { kind: "monitor.anomaly"; event: string; where?: string; filter?: ExprNode; threshold: number; windowBlocks: number }
  | { kind: "monitor.heartbeat"; where: string; expectedWithinBlocks: number }
  | { kind: "monitor.wallet"; addresses: Hex[]; minBalanceGlm: string; checkEveryBlocks: number }
  | { kind: "webhook.inbound"; route?: string }
  | { kind: "evm.event"; chainId: number; contract: Hex; event?: string; filter?: ExprNode }

export const ACTION_KINDS_V2 = [
  "arkiv.extend",
  "arkiv.create",
  "arkiv.patch",
  "arkiv.delete",
  "arkiv.receipt",
  "archive.cold",
  "webhook.http",
  "notify.telegram",
  "notify.discord",
  "notify.slack",
  "notify.pagerduty",
  "workflow.trigger",
] as const
export type ActionKindV2 = (typeof ACTION_KINDS_V2)[number]

export type StepEnvelope = {
  name?: string
  next?: string
  onFail?: string
  compensateStepId?: string
  retryPolicy?: { maxAttempts?: number; backoffMs?: number }
  timeoutMs?: number
}

export type WorkflowStep = StepEnvelope &
  (
    | { kind: "condition"; expr: ExprNode; thenStep: string; elseStep?: string }
    | { kind: "switch"; path: string; cases: Record<string, string>; defaultStep?: string }
    | { kind: "wait.blocks"; blocks: number }
    | { kind: "wait.until"; timestampSec: number }
    | { kind: "wait.entity"; target: Hex; where: ExprNode; timeoutBlocks: number; onMatch: string; onTimeout?: string }
    | { kind: "wait.quorum"; targets: Hex[]; where?: ExprNode; required: number; timeoutBlocks: number; onMatch: string; onTimeout?: string }
    | { kind: "wait.approval"; approvers: Hex[]; required: number; timeoutBlocks: number; summary?: string; onApprove: string; onTimeout?: string }
    | { kind: "parallel"; branches: string[][]; join: "all" | "any" | "settled"; failFast?: boolean }
    | { kind: "batch.map"; itemsPath: string; stepId: string; concurrency?: number; maxItems?: number }
    | { kind: "debounce"; windowSec: number; maxBatch?: number; keyExpr?: string }
    | { kind: "cooldown"; windowSec: number; dedupeKeyPath?: string }
    | { kind: "action"; action: ActionKindV2; destination?: string; params?: Record<string, unknown> }
  )

export type WorkflowGuardrails = {
  maxRuns?: number
  maxSpendGlm?: string
  maxExtendDays?: number
  cooldownSec?: number
  dedupeKeyPath?: string
  concurrencyLimit?: number
}

export type WorkflowDefinitionV2 = {
  slug: string
  name: string
  description?: string
  app?: string
  version: number
  trigger: TriggerSpec
  entryStepId: string
  steps: Record<string, WorkflowStep>
  guardrails?: WorkflowGuardrails
  worker?: "any" | Hex
  paused?: boolean
  shadow?: boolean
  receiptMode?: ReceiptMode
  onFailGlobal?: string
  source?: TriggerSource
}

export type WorkflowEntity = WorkflowDefinitionV2 & {
  key: Hex
  creator: Hex
  owner: Hex
  createdAt: bigint
  expiresAt: bigint
  v: number
}

export type MonitorDefinitionV2 = {
  slug: string
  name: string
  app?: string
  network?: string
  severity: MonitorSeverity
  paused?: boolean
  shadow?: boolean
  worker?: "any" | Hex
  watch: TriggerSpec
  where?: ExprNode
  cooldownSec?: number
  digest?: { windowSec: number; maxBatch?: number }
  notify?: string[]
  workflowRef?: string
  nextCheckBlock?: string
}

export type MonitorEntity = MonitorDefinitionV2 & {
  key: Hex
  creator: Hex
  owner: Hex
  createdAt: bigint
  expiresAt: bigint
  v: number
}

export type RunEntity = {
  key: Hex
  creator: Hex
  workflow: Hex
  ruleCreator: Hex
  status: RunStatus
  stepId: string
  source: TriggerSource
  startedAt: bigint
  createdAt: bigint
  expiresAt: bigint
  data: Record<string, unknown>
}

export type WaitpointKind = "blocks" | "until" | "entity" | "quorum" | "approval"
export type WaitpointStatus = "waiting" | "resolved" | "timed_out" | "cancelled"

export type WaitpointEntity = {
  key: Hex
  creator: Hex
  runId: string
  workflow: Hex
  stepId: string
  kind: WaitpointKind
  status: WaitpointStatus
  target?: Hex
  worker: Hex | "any"
  expiresAt: bigint
  createdAt: bigint
  data: Record<string, unknown>
}

export type ReceiptV2 = {
  key: Hex
  worker: Hex
  workflow: Hex
  ruleCreator: Hex
  runId: string
  stepId: string
  action: string
  status: ReceiptV2Status
  source: TriggerSource
  deadline: bigint
  firedAt: bigint
  createdAt: bigint
  result: Record<string, unknown>
  reason: string
}

// ---- Helpers --------------------------------------------------------------------------------

function attrsOf(e: QueriedEntity): Record<string, { type?: string; value?: unknown } | undefined> {
  return e.$attributes ?? e.attributes ?? {}
}

function val(a: Record<string, { type?: string; value?: unknown } | undefined>, name: string): unknown {
  return a[name]?.value
}

function big(a: Record<string, { type?: string; value?: unknown } | undefined>, name: string): bigint {
  const v = val(a, name)
  return typeof v === "bigint" ? v : v === undefined ? 0n : BigInt(v as number | string)
}

function decodePayload(e: QueriedEntity): Record<string, any> {
  const attrPayload = val(attrsOf(e), "payload")
  let raw: Uint8Array | undefined
  if (attrPayload instanceof Uint8Array) raw = attrPayload
  else if (typeof attrPayload === "string" && attrPayload.startsWith("0x")) {
    try {
      raw = hexToBytes(attrPayload as Hex)
    } catch {
      raw = undefined
    }
  } else raw = e.payload
  try {
    return raw?.length ? JSON.parse(new TextDecoder().decode(raw)) : {}
  } catch {
    return {}
  }
}

function encodePayload(data: unknown): Uint8Array {
  const raw = enc.encode(JSON.stringify(data))
  if (raw.byteLength > MAX_PAYLOAD_BYTES) {
    throw new SchemaError(`entity payload is ${raw.byteLength} bytes, over ${MAX_PAYLOAD_BYTES}-byte limit`)
  }
  return raw
}

function stepRefs(step: WorkflowStep): string[] {
  const out: string[] = []
  if (step.next) out.push(step.next)
  if (step.onFail) out.push(step.onFail)
  if (step.compensateStepId) out.push(step.compensateStepId)
  switch (step.kind) {
    case "condition":
      out.push(step.thenStep)
      if (step.elseStep) out.push(step.elseStep)
      break
    case "switch":
      out.push(...Object.values(step.cases))
      if (step.defaultStep) out.push(step.defaultStep)
      break
    case "wait.entity":
    case "wait.quorum":
      out.push(step.onMatch)
      if (step.onTimeout) out.push(step.onTimeout)
      break
    case "wait.approval":
      out.push(step.onApprove)
      if (step.onTimeout) out.push(step.onTimeout)
      break
    case "parallel":
      for (const b of step.branches) out.push(...b)
      break
    case "batch.map":
      out.push(step.stepId)
      break
  }
  return out
}

// ---- Validation -----------------------------------------------------------------------------

export function validateTriggerSpec(t: TriggerSpec): void {
  if (!t || typeof t !== "object" || !t.kind) throw new SchemaError("trigger.kind is required")
  switch (t.kind) {
    case "entity.expiring":
      if (!HEX64.test(t.target)) throw new SchemaError("entity.expiring target must be a 0x + 64 hex entity key")
      break
    case "collection.expiring":
      if (!t.where?.trim()) throw new SchemaError("collection.expiring requires a where filter")
      if (!(t.leadBlocks >= 0)) throw new SchemaError("collection.expiring leadBlocks must be >= 0")
      if (t.filter) validateExpr(t.filter)
      break
    case "evm.event":
      if (!Number.isInteger(t.chainId) || t.chainId <= 0) throw new SchemaError("evm.event chainId must be a positive integer")
      if (!HEX40.test(t.contract)) throw new SchemaError("evm.event contract must be a 0x + 40 hex address")
      if (t.filter) validateExpr(t.filter)
      break
    case "schedule.block":
      if (!/^\d+$/.test(t.fireAt) || BigInt(t.fireAt) <= 0n) throw new SchemaError("schedule.block fireAt must be a positive integer string")
      break
    case "schedule.recurring":
      if (!(t.everyBlocks > 0)) throw new SchemaError("schedule.recurring everyBlocks must be > 0")
      break
    case "monitor.anomaly":
      if (!(t.threshold > 0)) throw new SchemaError("monitor.anomaly threshold must be > 0")
      if (!(t.windowBlocks > 0)) throw new SchemaError("monitor.anomaly windowBlocks must be > 0")
      if (t.filter) validateExpr(t.filter)
      break
    case "monitor.heartbeat":
      if (!t.where?.trim()) throw new SchemaError("monitor.heartbeat requires a where filter")
      if (!(t.expectedWithinBlocks > 0)) throw new SchemaError("monitor.heartbeat expectedWithinBlocks must be > 0")
      break
    case "monitor.wallet":
      if (!Array.isArray(t.addresses) || t.addresses.length === 0) throw new SchemaError("monitor.wallet requires at least one address")
      for (const a of t.addresses) {
        if (!HEX40.test(a)) throw new SchemaError(`invalid wallet address "${a}" in monitor.wallet`)
      }
      if (!(Number(t.minBalanceGlm) >= 0)) throw new SchemaError("monitor.wallet minBalanceGlm must be >= 0")
      break
    case "entity.created":
    case "entity.updated":
    case "entity.deleted":
    case "entity.transferred":
      if (t.filter) validateExpr(t.filter)
      break
    case "webhook.inbound":
      break
    default:
      throw new SchemaError(`unsupported trigger kind "${(t as any).kind}"`)
  }
}

export function validateWorkflow(def: WorkflowDefinitionV2): string[] {
  const warnings: string[] = []
  if (!SLUG_RE.test(def.slug)) throw new SchemaError(`workflow slug "${def.slug}" must match ${SLUG_RE}`)
  if (!def.name?.trim()) throw new SchemaError("workflow name is required")
  if (def.app && byteLen(def.app) > MAX_STRING_BYTES) throw new SchemaError(`app exceeds ${MAX_STRING_BYTES} bytes`)
  if (def.worker && def.worker !== "any" && !HEX40.test(def.worker)) throw new SchemaError('worker must be "any" or 0x40 address')
  validateTriggerSpec(def.trigger)

  if (!def.steps || typeof def.steps !== "object" || !Object.keys(def.steps).length) {
    throw new SchemaError("workflow must define at least one step")
  }
  if (!Object.prototype.hasOwnProperty.call(def.steps, def.entryStepId)) {
    throw new SchemaError(`entryStepId "${def.entryStepId}" does not exist in steps`)
  }
  if (def.onFailGlobal && !Object.prototype.hasOwnProperty.call(def.steps, def.onFailGlobal)) {
    throw new SchemaError(`onFailGlobal "${def.onFailGlobal}" does not exist in steps`)
  }

  for (const [id, step] of Object.entries(def.steps)) {
    for (const ref of stepRefs(step)) {
      if (!Object.prototype.hasOwnProperty.call(def.steps, ref)) {
        throw new SchemaError(`step "${id}" references unknown step "${ref}"`)
      }
    }
    if (step.kind === "condition") validateExpr(step.expr)
    if (step.kind === "wait.entity") {
      if (!HEX64.test(step.target)) throw new SchemaError(`wait.entity step "${id}" target must be 0x64 key`)
      if (!(step.timeoutBlocks > 0)) throw new SchemaError(`wait.entity step "${id}" timeoutBlocks must be > 0`)
      validateExpr(step.where)
    }
    if (step.kind === "wait.quorum") {
      if (step.required <= 0 || step.required > step.targets.length) throw new SchemaError(`wait.quorum step "${id}" required must be 1..${step.targets.length}`)
      if (!(step.timeoutBlocks > 0)) throw new SchemaError(`wait.quorum step "${id}" timeoutBlocks must be > 0`)
      if (step.where) validateExpr(step.where)
    }
    if (step.kind === "wait.approval") {
      if (!step.approvers.length || step.approvers.some((a) => !HEX40.test(a))) throw new SchemaError(`wait.approval step "${id}" has invalid approvers`)
      if (step.required <= 0 || step.required > step.approvers.length) throw new SchemaError(`wait.approval step "${id}" required must be 1..${step.approvers.length}`)
    }
    if (step.kind === "action") {
      if (!ACTION_KINDS_V2.includes(step.action)) throw new SchemaError(`unknown action "${step.action}" in step "${id}"`)
      const p = step.params ?? {}
      if (step.action === "notify.telegram" && typeof p.chat === "string") {
        if (!p.chat.startsWith(SEALED_PREFIX) && !p.chat.startsWith(SEALED_V2_PREFIX)) {
          throw new SchemaError(`step "${id}" telegram chat must be sealed (never plaintext on Arkiv)`)
        }
      }
      if (typeof p.url === "string" && SECRET_URL_RE.test(p.url)) {
        warnings.push(`step "${id}" URL looks secret-bearing; seal it or move it to a Connection`)
      }
    }
  }

  // DFS cycle detection (DAG invariant — bounded loops only via batch.map).
  const state = new Map<string, 1 | 2>()
  const visit = (id: string) => {
    const st = state.get(id)
    if (st === 1) throw new SchemaError(`workflow DAG contains a cycle involving step "${id}"`)
    if (st === 2) return
    state.set(id, 1)
    for (const ref of stepRefs(def.steps[id])) {
      if (ref !== id || def.steps[id].kind !== "batch.map") visit(ref)
    }
    state.set(id, 2)
  }
  visit(def.entryStepId)

  encodePayload(def)
  return warnings
}

export function validateMonitor(def: MonitorDefinitionV2): string[] {
  const warnings: string[] = []
  if (!SLUG_RE.test(def.slug)) throw new SchemaError(`monitor slug "${def.slug}" must match ${SLUG_RE}`)
  if (!def.name?.trim()) throw new SchemaError("monitor name is required")
  if (!["info", "warning", "critical"].includes(def.severity)) throw new SchemaError(`invalid monitor severity "${def.severity}"`)
  if (def.worker && def.worker !== "any" && !HEX40.test(def.worker)) throw new SchemaError('worker must be "any" or 0x40 address')
  validateTriggerSpec(def.watch)
  if (def.where) validateExpr(def.where)
  encodePayload(def)
  return warnings
}

// ---- Builders & Parsers ---------------------------------------------------------------------

export function workflowToCreate(
  def: WorkflowDefinitionV2,
  opts: { lifetimeDays?: number; fireAtBlock?: bigint } = {},
): CreateEntityParameters<typeof WorkflowSchema> {
  validateWorkflow(def)
  const lifetimeDays = opts.lifetimeDays ?? 90
  const fireAt = opts.fireAtBlock ?? (def.trigger.kind === "schedule.block" ? BigInt(def.trigger.fireAt) : undefined)
  const target = def.trigger.kind === "entity.expiring" ? def.trigger.target.toLowerCase() : undefined
  const values: Record<string, any> = {
    type: str(TYPES_V2.workflow),
    v: i32(SCHEMA_V2_VERSION),
    ver: i32(def.version),
    app: str(def.app ?? "arkiv-triggers"),
    slug: str(def.slug),
    trigkind: str(def.trigger.kind),
    worker: str((def.worker ?? "any").toLowerCase()),
    paused: i32(def.paused ? 1 : 0),
    shadow: i32(def.shadow ? 1 : 0),
    receiptmode: str(def.receiptMode ?? "onchain"),
    payload: bytes(encodePayload(def)),
  }
  if (target) values.target = str(target)
  if (fireAt !== undefined) values.fireat = u64(fireAt)
  checkAttributes(values)
  return {
    schema: WorkflowSchema,
    values: values as CreateEntityParameters<typeof WorkflowSchema>["values"],
    expiration: ExpirationTime.fromDays(lifetimeDays),
  }
}

export function parseWorkflow(e: QueriedEntity): WorkflowEntity | undefined {
  const a = attrsOf(e)
  if (val(a, "type") !== TYPES_V2.workflow || Number(val(a, "v")) !== SCHEMA_V2_VERSION) return undefined
  const p = decodePayload(e) as Partial<WorkflowDefinitionV2>
  if (!p.trigger || !p.entryStepId || !p.steps) return undefined
  return {
    key: (e.$key ?? e.key)!,
    creator: (e.$creator ?? e.creator)!,
    owner: (e.$owner ?? e.owner)!,
    createdAt: e.$createdAt ?? e.createdAt ?? 0n,
    expiresAt: e.$expiresAt ?? e.expiresAt ?? 0n,
    v: SCHEMA_V2_VERSION,
    slug: String(val(a, "slug") ?? p.slug ?? ""),
    name: p.name ?? "",
    description: p.description,
    app: val(a, "app") as string | undefined,
    version: Number(val(a, "ver") ?? p.version ?? 1),
    trigger: p.trigger,
    entryStepId: p.entryStepId,
    steps: p.steps,
    guardrails: p.guardrails,
    worker: (val(a, "worker") as "any" | Hex) ?? "any",
    paused: Number(val(a, "paused") ?? 0) === 1,
    shadow: Number(val(a, "shadow") ?? 0) === 1,
    receiptMode: (val(a, "receiptmode") === "signed" ? "signed" : "onchain") as ReceiptMode,
    onFailGlobal: p.onFailGlobal,
    source: p.source,
  }
}

export function monitorToCreate(
  def: MonitorDefinitionV2,
  opts: { lifetimeDays?: number; nextCheckBlock?: bigint } = {},
): CreateEntityParameters<typeof MonitorSchema> {
  validateMonitor(def)
  const values = {
    type: str(TYPES_V2.monitor),
    v: i32(SCHEMA_V2_VERSION),
    app: str(def.app ?? "arkiv-triggers"),
    slug: str(def.slug),
    kind: str(def.watch.kind),
    severity: str(def.severity),
    paused: i32(def.paused ? 1 : 0),
    shadow: i32(def.shadow ? 1 : 0),
    worker: str((def.worker ?? "any").toLowerCase()),
    nextcheck: u64(opts.nextCheckBlock ?? (def.nextCheckBlock ? BigInt(def.nextCheckBlock) : 0n)),
    payload: bytes(encodePayload(def)),
  }
  checkAttributes(values)
  return {
    schema: MonitorSchema,
    values,
    expiration: ExpirationTime.fromDays(opts.lifetimeDays ?? 90),
  }
}

export function parseMonitor(e: QueriedEntity): MonitorEntity | undefined {
  const a = attrsOf(e)
  if (val(a, "type") !== TYPES_V2.monitor || Number(val(a, "v")) !== SCHEMA_V2_VERSION) return undefined
  const p = decodePayload(e) as Partial<MonitorDefinitionV2>
  if (!p.watch) return undefined
  return {
    key: (e.$key ?? e.key)!,
    creator: (e.$creator ?? e.creator)!,
    owner: (e.$owner ?? e.owner)!,
    createdAt: e.$createdAt ?? e.createdAt ?? 0n,
    expiresAt: e.$expiresAt ?? e.expiresAt ?? 0n,
    v: SCHEMA_V2_VERSION,
    slug: String(val(a, "slug") ?? p.slug ?? ""),
    name: p.name ?? "",
    app: val(a, "app") as string | undefined,
    network: p.network,
    severity: (val(a, "severity") as MonitorSeverity) ?? p.severity ?? "info",
    paused: Number(val(a, "paused") ?? 0) === 1,
    shadow: Number(val(a, "shadow") ?? 0) === 1,
    worker: (val(a, "worker") as "any" | Hex) ?? "any",
    watch: p.watch,
    where: p.where,
    cooldownSec: p.cooldownSec,
    digest: p.digest,
    notify: p.notify,
    workflowRef: p.workflowRef,
    nextCheckBlock: big(a, "nextcheck").toString(),
  }
}

export function runToCreate(r: {
  workflow: Hex
  ruleCreator: Hex
  status: RunStatus
  stepId: string
  source: TriggerSource
  startedAt: bigint
  data?: Record<string, unknown>
  retentionDays?: number
}): CreateEntityParameters<typeof RunSchema> {
  const values = {
    type: str(TYPES_V2.run),
    v: i32(SCHEMA_V2_VERSION),
    workflow: str(r.workflow.toLowerCase()),
    rulecreator: str(r.ruleCreator.toLowerCase()),
    status: str(r.status),
    stepid: str(r.stepId),
    source: str(r.source),
    startedat: u64(r.startedAt),
    payload: bytes(encodePayload(r.data ?? {})),
  }
  checkAttributes(values)
  return {
    schema: RunSchema,
    values,
    expiration: ExpirationTime.fromDays(r.retentionDays ?? LIFETIMES.receiptDays),
  }
}

export function parseRun(e: QueriedEntity): RunEntity | undefined {
  const a = attrsOf(e)
  if (val(a, "type") !== TYPES_V2.run || Number(val(a, "v")) !== SCHEMA_V2_VERSION) return undefined
  return {
    key: (e.$key ?? e.key)!,
    creator: (e.$creator ?? e.creator)!,
    workflow: val(a, "workflow") as Hex,
    ruleCreator: val(a, "rulecreator") as Hex,
    status: val(a, "status") as RunStatus,
    stepId: String(val(a, "stepid") ?? ""),
    source: (val(a, "source") as TriggerSource) ?? "event",
    startedAt: big(a, "startedat"),
    createdAt: e.$createdAt ?? e.createdAt ?? 0n,
    expiresAt: e.$expiresAt ?? e.expiresAt ?? 0n,
    data: decodePayload(e),
  }
}

export function waitpointToCreate(w: {
  runId: string
  workflow: Hex
  stepId: string
  kind: WaitpointKind
  status?: WaitpointStatus
  target?: Hex
  worker: Hex | "any"
  timeoutBlock: bigint
  data?: Record<string, unknown>
}): CreateEntityParameters<typeof WaitpointSchema> {
  const values: Record<string, any> = {
    type: str(TYPES_V2.waitpoint),
    v: i32(SCHEMA_V2_VERSION),
    runid: str(w.runId),
    workflow: str(w.workflow.toLowerCase()),
    stepid: str(w.stepId),
    kind: str(w.kind),
    status: str(w.status ?? "waiting"),
    worker: str(w.worker.toLowerCase()),
    payload: bytes(encodePayload(w.data ?? {})),
  }
  if (w.target) values.target = str(w.target.toLowerCase())
  checkAttributes(values)
  return {
    schema: WaitpointSchema,
    values: values as CreateEntityParameters<typeof WaitpointSchema>["values"],
    expiration: ExpirationTime.atBlock(w.timeoutBlock, { atLeast: ExpirationTime.fromSeconds(60) }),
  }
}

export function parseWaitpoint(e: QueriedEntity): WaitpointEntity | undefined {
  const a = attrsOf(e)
  if (val(a, "type") !== TYPES_V2.waitpoint || Number(val(a, "v")) !== SCHEMA_V2_VERSION) return undefined
  return {
    key: (e.$key ?? e.key)!,
    creator: (e.$creator ?? e.creator)!,
    runId: String(val(a, "runid") ?? ""),
    workflow: val(a, "workflow") as Hex,
    stepId: String(val(a, "stepid") ?? ""),
    kind: val(a, "kind") as WaitpointKind,
    status: val(a, "status") as WaitpointStatus,
    target: val(a, "target") as Hex | undefined,
    worker: (val(a, "worker") as Hex | "any") ?? "any",
    createdAt: e.$createdAt ?? e.createdAt ?? 0n,
    expiresAt: e.$expiresAt ?? e.expiresAt ?? 0n,
    data: decodePayload(e),
  }
}

export function receiptV2ToCreate(r: {
  workflow: Hex
  ruleCreator: Hex
  runId: string
  stepId: string
  action: string
  status: ReceiptV2Status
  source: TriggerSource
  deadline: bigint
  firedAt: bigint
  result: Record<string, unknown>
  reason: string
}): CreateEntityParameters<typeof ReceiptV2Schema> {
  const values = {
    type: str(TYPES_V2.receipt),
    v: i32(SCHEMA_V2_VERSION),
    workflow: str(r.workflow.toLowerCase()),
    rulecreator: str(r.ruleCreator.toLowerCase()),
    runid: str(r.runId),
    stepid: str(r.stepId),
    action: str(r.action),
    status: str(r.status),
    source: str(r.source),
    deadline: u64(r.deadline),
    firedat: u64(r.firedAt),
    payload: bytes(encodePayload({ result: r.result, reason: r.reason })),
  }
  checkAttributes(values)
  return {
    schema: ReceiptV2Schema,
    values,
    expiration: ExpirationTime.fromDays(LIFETIMES.receiptDays),
  }
}

export function parseReceiptV2(e: QueriedEntity): ReceiptV2 | undefined {
  const a = attrsOf(e)
  if (val(a, "type") !== TYPES_V2.receipt || Number(val(a, "v")) !== SCHEMA_V2_VERSION) return undefined
  const p = decodePayload(e)
  return {
    key: (e.$key ?? e.key)!,
    worker: (e.$creator ?? e.creator)!,
    workflow: val(a, "workflow") as Hex,
    ruleCreator: val(a, "rulecreator") as Hex,
    runId: String(val(a, "runid") ?? ""),
    stepId: String(val(a, "stepid") ?? ""),
    action: String(val(a, "action") ?? ""),
    status: val(a, "status") as ReceiptV2Status,
    source: (val(a, "source") as TriggerSource) ?? "event",
    deadline: big(a, "deadline"),
    firedAt: big(a, "firedat"),
    createdAt: e.$createdAt ?? e.createdAt ?? 0n,
    result: p.result ?? {},
    reason: p.reason ?? "",
  }
}

/** Losslessly normalizes a legacy v1 `trg.rule` into an in-memory `WorkflowEntity` v2. */
export function normalizeRuleToWorkflow(rule: Rule): WorkflowEntity {
  const actionMap: Record<Rule["action"], ActionKindV2> = {
    receipt: "arkiv.receipt",
    extend: "arkiv.extend",
    webhook: "webhook.http",
    telegram: "notify.telegram",
  }
  const trigger: TriggerSpec =
    rule.trigger.on === "expire"
      ? { kind: "entity.expiring", target: rule.trigger.target, offsetBlocks: (rule.trigger.offset ?? 0n).toString() }
      : { kind: "schedule.block", fireAt: rule.trigger.fireAt.toString(), offsetBlocks: (rule.trigger.offset ?? 0n).toString() }

  return {
    key: rule.key,
    creator: rule.creator,
    owner: rule.owner,
    createdAt: rule.createdAt,
    expiresAt: rule.expiresAt,
    v: 1,
    version: 1,
    slug: `rule-${rule.key.slice(2, 14).toLowerCase()}`,
    name: rule.name ?? rule.key.slice(0, 12),
    app: rule.app,
    worker: rule.worker,
    paused: false,
    shadow: false,
    receiptMode: "onchain",
    trigger,
    entryStepId: "act",
    steps: {
      act: {
        kind: "action",
        action: actionMap[rule.action],
        params: {
          message: rule.message,
          chat: rule.chat,
          url: rule.url,
          extendDays: rule.extendDays,
          extendMode: rule.extendMode ?? "additive",
          retries: rule.retries,
        },
      },
    },
    source: "sdk",
  }
}

export { DAY_BLOCKS }
