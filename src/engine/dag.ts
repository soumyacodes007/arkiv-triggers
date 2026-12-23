// Durable Workflow DAG Engine executing all Wave 2 primitives beyond IF/ELSE:
//   condition, switch, wait.blocks/until/entity/quorum/approval (Arkiv TTL waitpoints),
//   parallel (all/any/settled), batch.map (bounded concurrency), debounce/digest,
//   cooldown/dedupe, action (with shadow dry-run), and try/compensate (reverse saga rollback).

import type { Hex } from "viem"
import type { ActionKindV2, RunStatus, WorkflowDefinitionV2, WorkflowStep } from "../schema-v2"
import { evaluateExpr, renderTemplate, resolvePath } from "./expr"
import { WaitpointManager, type WaitpointResolution, type WaitpointState } from "./waitpoints"

export const MAX_WORKFLOW_DEPTH = 3
export const MAX_BATCH_MAP_ITEMS = 100

export type StepLogEntry = {
  stepId: string
  kind: WorkflowStep["kind"]
  status: "ok" | "failed" | "skipped" | "shadow" | "waiting" | "compensated"
  output?: Record<string, unknown>
  error?: string
  latencyMs: number
}

export type WorkflowRunState = {
  runId: string
  workflowKey: Hex
  workflowSlug: string
  status: RunStatus
  currentStepId?: string
  depth: number
  shadow: boolean
  startedAtBlock: bigint
  triggerCtx: Record<string, unknown>
  stepOutputs: Record<string, Record<string, unknown>>
  completedCompensations: string[] // stepIds whose compensateStepId should run on failure
  history: StepLogEntry[]
  waitpoint?: WaitpointState
}

export type ActionExecResult = { ok: boolean; output?: Record<string, unknown>; error?: string }

export type ActionExecutor = (args: {
  stepId: string
  action: ActionKindV2
  destination?: string
  params: Record<string, unknown>
  ctx: Record<string, unknown>
  run: WorkflowRunState
  depth: number
}) => Promise<ActionExecResult>

export type WorkflowEngineOptions = {
  executeAction: ActionExecutor
  waitpoints?: WaitpointManager
  now?: () => number
  blockTimeMs?: number
}

function interpolateParams(params: Record<string, unknown>, ctx: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string") out[k] = renderTemplate(v, ctx)
    else out[k] = v
  }
  return out
}

export class WorkflowEngine {
  readonly #waitpoints: WaitpointManager
  readonly #now: () => number
  readonly #cooldowns = new Map<string, number>()
  readonly #runCounts = new Map<string, number>()
  readonly #activeRuns = new Map<string, number>()
  readonly #debounces = new Map<string, { items: unknown[]; firstAt: number }>()

  constructor(private readonly opts: WorkflowEngineOptions) {
    this.#waitpoints = opts.waitpoints ?? new WaitpointManager()
    this.#now = opts.now ?? Date.now
  }

  get waitpoints(): WaitpointManager {
    return this.#waitpoints
  }

  /** Flushes any buffered debounce items for a given `${workflowKey}:${stepId}:${dedupeKey}` bucket. */
  flushDebounce(bucketKey: string): { count: number; items: unknown[]; firstAt: number } | undefined {
    const b = this.#debounces.get(bucketKey)
    if (!b || !b.items.length) return undefined
    this.#debounces.delete(bucketKey)
    return { count: b.items.length, items: b.items, firstAt: b.firstAt }
  }

  async execute(
    workflow: WorkflowDefinitionV2,
    workflowKey: Hex,
    triggerCtx: Record<string, unknown>,
    opts: {
      runId?: string
      currentBlock?: bigint
      depth?: number
      shadow?: boolean
      worker?: Hex | "any"
    } = {},
  ): Promise<WorkflowRunState> {
    const depth = opts.depth ?? 0
    const shadow = opts.shadow ?? !!workflow.shadow
    const runId = opts.runId ?? `run-${workflow.slug}-${this.#now()}-${Math.floor(Math.random() * 1e6)}`
    const currentBlock = opts.currentBlock ?? 0n

    const state: WorkflowRunState = {
      runId,
      workflowKey,
      workflowSlug: workflow.slug,
      status: "executing",
      currentStepId: workflow.entryStepId,
      depth,
      shadow,
      startedAtBlock: currentBlock,
      triggerCtx,
      stepOutputs: {},
      completedCompensations: [],
      history: [],
    }

    // Recursion / depth guard for workflow.trigger composition.
    if (depth > MAX_WORKFLOW_DEPTH) {
      state.status = "failed"
      state.history.push({ stepId: workflow.entryStepId, kind: "action", status: "failed", error: `max workflow depth (${MAX_WORKFLOW_DEPTH}) exceeded`, latencyMs: 0 })
      return state
    }

    // Guardrails: maxRuns, concurrencyLimit, cooldownSec.
    const g = workflow.guardrails
    const wk = workflowKey.toLowerCase()
    if (g?.maxRuns !== undefined && (this.#runCounts.get(wk) ?? 0) >= g.maxRuns) {
      state.status = "skipped"
      state.history.push({ stepId: workflow.entryStepId, kind: "cooldown", status: "skipped", output: { reason: `maxRuns (${g.maxRuns}) reached` }, latencyMs: 0 })
      return state
    }
    const active = this.#activeRuns.get(wk) ?? 0
    if (g?.concurrencyLimit !== undefined && active >= g.concurrencyLimit) {
      state.status = "skipped"
      state.history.push({ stepId: workflow.entryStepId, kind: "cooldown", status: "skipped", output: { reason: `concurrencyLimit (${g.concurrencyLimit}) reached` }, latencyMs: 0 })
      return state
    }
    if (g?.cooldownSec && g.cooldownSec > 0) {
      const dedupeKey = g.dedupeKeyPath ? String(resolvePath(triggerCtx, g.dedupeKeyPath) ?? "default") : "default"
      const ck = `${wk}:${dedupeKey}`
      const last = this.#cooldowns.get(ck)
      if (last !== undefined && this.#now() - last < g.cooldownSec * 1000) {
        state.status = "skipped"
        state.history.push({ stepId: workflow.entryStepId, kind: "cooldown", status: "skipped", output: { reason: "workflow cooldown active", dedupeKey }, latencyMs: 0 })
        return state
      }
      this.#cooldowns.set(ck, this.#now())
    }

    this.#activeRuns.set(wk, active + 1)
    try {
      const res = await this.#runFrom(workflow, state, workflow.entryStepId, currentBlock, opts.worker ?? "any")
      if (res.status !== "skipped" && res.status !== "waiting") {
        this.#runCounts.set(wk, (this.#runCounts.get(wk) ?? 0) + 1)
      }
      return res
    } finally {
      this.#activeRuns.set(wk, Math.max(0, (this.#activeRuns.get(wk) ?? 1) - 1))
    }
  }

  /** Resumes a paused run once its Arkiv TTL waitpoint matches or times out. */
  async resume(
    workflow: WorkflowDefinitionV2,
    state: WorkflowRunState,
    resolution: Exclude<WaitpointResolution, { status: "waiting" }>,
    currentBlock: bigint,
    worker: Hex | "any" = "any",
  ): Promise<WorkflowRunState> {
    const wp = state.waitpoint
    state.waitpoint = undefined
    if (wp) {
      state.stepOutputs[wp.stepId] = resolution.output
      state.history.push({
        stepId: wp.stepId,
        kind: wp.kind === "blocks" ? "wait.blocks" : wp.kind === "until" ? "wait.until" : wp.kind === "entity" ? "wait.entity" : wp.kind === "quorum" ? "wait.quorum" : "wait.approval",
        status: resolution.status === "matched" ? "ok" : "failed",
        output: resolution.output,
        latencyMs: 0,
      })
    }

    if (resolution.status === "timed_out" && !resolution.nextStep) {
      state.status = "timed_out"
      return state
    }
    if (!resolution.nextStep) {
      state.status = state.shadow ? "shadow" : "completed"
      return state
    }
    state.status = "executing"
    return this.#runFrom(workflow, state, resolution.nextStep, currentBlock, worker)
  }

  #ctxFor(state: WorkflowRunState): Record<string, unknown> {
    return {
      trigger: state.triggerCtx,
      workflow: { key: state.workflowKey, slug: state.workflowSlug },
      run: { id: state.runId, shadow: state.shadow },
      steps: Object.fromEntries(Object.entries(state.stepOutputs).map(([k, v]) => [k, { output: v }])),
    }
  }

  async #runFrom(
    workflow: WorkflowDefinitionV2,
    state: WorkflowRunState,
    startStepId: string,
    currentBlock: bigint,
    worker: Hex | "any",
  ): Promise<WorkflowRunState> {
    let stepId: string | undefined = startStepId
    let guard = 0
    const MAX_STEPS = 128

    while (stepId) {
      guard++
      if (guard > MAX_STEPS) {
        state.status = "failed"
        state.history.push({ stepId, kind: "condition", status: "failed", error: "exceeded max step evaluations", latencyMs: 0 })
        return state
      }
      const step: WorkflowStep | undefined = workflow.steps[stepId]
      if (!step) {
        state.status = "failed"
        state.history.push({ stepId, kind: "action", status: "failed", error: `step "${stepId}" not found`, latencyMs: 0 })
        return state
      }
      state.currentStepId = stepId
      const started = this.#now()
      const ctx = this.#ctxFor(state)

      switch (step.kind) {
        case "condition": {
          const ok = evaluateExpr(step.expr, ctx)
          state.stepOutputs[stepId] = { result: ok }
          state.history.push({ stepId, kind: "condition", status: "ok", output: { result: ok }, latencyMs: this.#now() - started })
          stepId = ok ? step.thenStep : step.elseStep
          break
        }
        case "switch": {
          const keyVal = resolvePath(ctx, step.path)
          const keyStr = keyVal === undefined || keyVal === null ? "" : String(keyVal)
          const chosen = Object.prototype.hasOwnProperty.call(step.cases, keyStr) ? step.cases[keyStr] : step.defaultStep
          state.stepOutputs[stepId] = { value: keyStr, branch: chosen ?? null }
          state.history.push({ stepId, kind: "switch", status: "ok", output: state.stepOutputs[stepId], latencyMs: this.#now() - started })
          stepId = chosen
          break
        }
        case "cooldown": {
          const kVal = step.dedupeKeyPath ? resolvePath(ctx, step.dedupeKeyPath) : "default"
          const ck = `${state.workflowKey.toLowerCase()}:${stepId}:${String(kVal ?? "default")}`
          const last = this.#cooldowns.get(ck)
          if (last !== undefined && this.#now() - last < step.windowSec * 1000) {
            state.history.push({ stepId, kind: "cooldown", status: "skipped", output: { reason: "cooldown active" }, latencyMs: 0 })
            state.status = "skipped"
            return state
          }
          this.#cooldowns.set(ck, this.#now())
          state.history.push({ stepId, kind: "cooldown", status: "ok", latencyMs: 0 })
          stepId = step.next
          break
        }
        case "debounce": {
          const kVal = step.keyExpr ? resolvePath(ctx, step.keyExpr) : "default"
          const bk = `${state.workflowKey.toLowerCase()}:${stepId}:${String(kVal ?? "default")}`
          const cur = this.#debounces.get(bk) ?? { items: [], firstAt: this.#now() }
          cur.items.push(state.triggerCtx)
          this.#debounces.set(bk, cur)
          const elapsedMs = this.#now() - cur.firstAt
          const ready = (step.maxBatch !== undefined && cur.items.length >= step.maxBatch) || elapsedMs >= step.windowSec * 1000
          if (!ready) {
            state.history.push({ stepId, kind: "debounce", status: "waiting", output: { buffered: cur.items.length }, latencyMs: 0 })
            state.status = "waiting"
            return state
          }
          const flushed = this.flushDebounce(bk)!
          state.stepOutputs[stepId] = flushed
          state.history.push({ stepId, kind: "debounce", status: "ok", output: flushed, latencyMs: 0 })
          stepId = step.next
          break
        }
        case "wait.blocks":
        case "wait.until":
        case "wait.entity":
        case "wait.quorum":
        case "wait.approval": {
          const { state: wp } = this.#waitpoints.create(stepId, step, {
            runId: state.runId,
            workflowKey: state.workflowKey,
            currentBlock,
            worker,
            blockTimeMs: this.opts.blockTimeMs,
            nowSec: Math.floor(this.#now() / 1000),
          })
          state.waitpoint = wp
          state.status = "waiting"
          state.history.push({ stepId, kind: step.kind, status: "waiting", output: { expiresAt: wp.expiresAt.toString() }, latencyMs: this.#now() - started })
          return state
        }
        case "parallel": {
          const runners = step.branches.map((branch) => async () => {
            let out: { ok: boolean; error?: string; outputs: Record<string, unknown> } = { ok: true, outputs: {} }
            for (const sid of branch) {
              const sub = await this.#runSingleAction(workflow, state, sid, ctx)
              if (!sub.ok) {
                out = { ok: false, error: sub.error, outputs: sub.output ?? {} }
                if (step.failFast) throw new Error(sub.error ?? `branch step ${sid} failed`)
                break
              }
              out.outputs[sid] = sub.output ?? {}
            }
            return out
          })
          let ok = true
          let summary: Record<string, unknown>
          if (step.join === "any") {
            try {
              const first = await Promise.any(runners.map((r) => r().then((v) => (v.ok ? v : Promise.reject(new Error(v.error))))))
              summary = { join: "any", first }
            } catch {
              ok = false
              summary = { join: "any", error: "all branches failed" }
            }
          } else {
            const settled = await Promise.allSettled(runners.map((r) => r()))
            const results = settled.map((s) => (s.status === "fulfilled" ? s.value : { ok: false, error: String(s.reason) }))
            summary = { join: step.join, results }
            if (step.join === "all") ok = results.every((r) => r.ok)
          }
          state.stepOutputs[stepId] = summary
          state.history.push({ stepId, kind: "parallel", status: ok ? "ok" : "failed", output: summary, latencyMs: this.#now() - started })
          if (!ok) return this.#handleFailure(workflow, state, step.onFail ?? workflow.onFailGlobal, currentBlock, worker)
          stepId = step.next
          break
        }
        case "batch.map": {
          const raw = resolvePath(ctx, step.itemsPath)
          const arr = Array.isArray(raw) ? raw : []
          const limit = Math.min(step.maxItems ?? MAX_BATCH_MAP_ITEMS, MAX_BATCH_MAP_ITEMS)
          const items = arr.slice(0, limit)
          const concurrency = Math.max(1, Math.min(step.concurrency ?? 5, 25))
          let succeeded = 0
          let failed = 0
          const outputs: unknown[] = []

          for (let i = 0; i < items.length; i += concurrency) {
            const slice = items.slice(i, i + concurrency)
            const chunk = await Promise.all(
              slice.map(async (item, j) => {
                const itemCtx = { ...ctx, item, index: i + j }
                return this.#runSingleAction(workflow, state, step.stepId, itemCtx)
              }),
            )
            for (const c of chunk) {
              if (c.ok) succeeded++
              else failed++
              outputs.push(c.output ?? { error: c.error })
            }
          }
          state.stepOutputs[stepId] = { total: items.length, succeeded, failed, outputs }
          state.history.push({
            stepId,
            kind: "batch.map",
            status: failed === 0 ? "ok" : "failed",
            output: { total: items.length, succeeded, failed },
            latencyMs: this.#now() - started,
          })
          if (failed > 0 && step.onFail) {
            stepId = step.onFail
            break
          }
          stepId = step.next
          break
        }
        case "action": {
          const res = await this.#runSingleAction(workflow, state, stepId, ctx)
          if (!res.ok) {
            return this.#handleFailure(workflow, state, step.onFail ?? workflow.onFailGlobal, currentBlock, worker)
          }
          if (step.compensateStepId) state.completedCompensations.push(step.compensateStepId)
          stepId = step.next
          break
        }
      }
    }

    state.status = state.shadow ? "shadow" : "completed"
    return state
  }

  async #runSingleAction(
    workflow: WorkflowDefinitionV2,
    state: WorkflowRunState,
    stepId: string,
    ctx: Record<string, unknown>,
  ): Promise<ActionExecResult> {
    const step = workflow.steps[stepId]
    if (!step || step.kind !== "action") {
      return { ok: false, error: `step "${stepId}" is not an action step` }
    }
    const started = this.#now()
    const params = interpolateParams(step.params ?? {}, ctx)

    if (state.shadow) {
      const output = { simulated: true, action: step.action, destination: step.destination, params }
      state.stepOutputs[stepId] = output
      state.history.push({ stepId, kind: "action", status: "shadow", output, latencyMs: this.#now() - started })
      return { ok: true, output }
    }

    try {
      const res = await this.opts.executeAction({
        stepId,
        action: step.action,
        destination: step.destination,
        params,
        ctx,
        run: state,
        depth: state.depth,
      })
      if (res.output) state.stepOutputs[stepId] = res.output
      state.history.push({
        stepId,
        kind: "action",
        status: res.ok ? "ok" : "failed",
        output: res.output,
        error: res.error,
        latencyMs: this.#now() - started,
      })
      return res
    } catch (e) {
      const error = (e as Error).message
      state.history.push({ stepId, kind: "action", status: "failed", error, latencyMs: this.#now() - started })
      return { ok: false, error }
    }
  }

  async #handleFailure(
    workflow: WorkflowDefinitionV2,
    state: WorkflowRunState,
    fallbackStepId: string | undefined,
    currentBlock: bigint,
    worker: Hex | "any",
  ): Promise<WorkflowRunState> {
    // 1. Run registered Saga compensation steps in reverse order.
    if (state.completedCompensations.length > 0) {
      state.status = "compensating"
      const toRun = [...state.completedCompensations].reverse()
      state.completedCompensations = []
      let allCompOk = true
      for (const compId of toRun) {
        const res = await this.#runSingleAction(workflow, state, compId, this.#ctxFor(state))
        if (!res.ok) allCompOk = false
      }
      if (!fallbackStepId) {
        state.status = allCompOk ? "compensated" : "failed"
        return state
      }
    }

    if (fallbackStepId) {
      state.status = "executing"
      return this.#runFrom(workflow, state, fallbackStepId, currentBlock, worker)
    }

    state.status = "failed"
    return state
  }
}
