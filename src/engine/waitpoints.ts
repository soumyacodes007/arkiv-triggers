// Durable Waitpoint Manager mapped directly onto Arkiv entity TTL.
// When a workflow reaches wait.entity, wait.quorum, wait.approval, wait.blocks, or wait.until,
// Arkiv's native expiration acts as the waitpoint timeout (zero cron sweeps required).

import { type Hex, verifyMessage } from "viem"
import { type ExprNode, evaluateExpr } from "./expr"
import { type WaitpointKind, type WorkflowStep, waitpointToCreate } from "../schema-v2"

export type ApprovalMessageInput = {
  runId: string
  stepId: string
  workflowKey: Hex
}

/** Canonical EIP-191 message approvers sign to unblock a `wait.approval` gate. */
export function approvalMessage(input: ApprovalMessageInput): string {
  return `OpenTrigger approval: run=${input.runId} step=${input.stepId} workflow=${input.workflowKey.toLowerCase()}`
}

export type WaitpointState = {
  runId: string
  workflowKey: Hex
  stepId: string
  kind: WaitpointKind
  expiresAt: bigint
  onMatch: string
  onTimeout?: string
  target?: Hex
  targets?: Hex[]
  where?: ExprNode
  approvers?: Hex[]
  required?: number
  targetBlock?: bigint
  targetTimestampSec?: number
}

export type WaitpointResolution =
  | { status: "waiting" }
  | { status: "matched"; nextStep: string; output: Record<string, unknown> }
  | { status: "timed_out"; nextStep?: string; output: Record<string, unknown> }

export type WaitpointEvalContext = {
  currentBlock: bigint
  nowSec?: number
  getEntity?: (key: Hex) => Promise<Record<string, unknown> | undefined>
  /** Submitted EIP-191 signatures for `wait.approval` gates. */
  signatures?: readonly { address?: Hex; signature: Hex }[]
}

export class WaitpointManager {
  create(
    stepId: string,
    step: Extract<WorkflowStep, { kind: "wait.blocks" | "wait.until" | "wait.entity" | "wait.quorum" | "wait.approval" }>,
    opts: {
      runId: string
      workflowKey: Hex
      currentBlock: bigint
      worker: Hex | "any"
      blockTimeMs?: number
      nowSec?: number
    },
  ): { state: WaitpointState; createParams: ReturnType<typeof waitpointToCreate> } {
    const blockMs = opts.blockTimeMs ?? 2_000
    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)

    let state: WaitpointState
    let kind: WaitpointKind
    let target: Hex | undefined

    switch (step.kind) {
      case "wait.blocks": {
        kind = "blocks"
        const targetBlock = opts.currentBlock + BigInt(Math.max(1, step.blocks))
        state = {
          runId: opts.runId,
          workflowKey: opts.workflowKey,
          stepId,
          kind,
          expiresAt: targetBlock,
          targetBlock,
          onMatch: step.next ?? "",
        }
        break
      }
      case "wait.until": {
        kind = "until"
        const deltaSec = Math.max(1, step.timestampSec - nowSec)
        const expiresAt = opts.currentBlock + BigInt(Math.ceil((deltaSec * 1000) / blockMs))
        state = {
          runId: opts.runId,
          workflowKey: opts.workflowKey,
          stepId,
          kind,
          expiresAt,
          targetTimestampSec: step.timestampSec,
          onMatch: step.next ?? "",
        }
        break
      }
      case "wait.entity": {
        kind = "entity"
        target = step.target
        state = {
          runId: opts.runId,
          workflowKey: opts.workflowKey,
          stepId,
          kind,
          target,
          where: step.where,
          expiresAt: opts.currentBlock + BigInt(step.timeoutBlocks),
          onMatch: step.onMatch,
          onTimeout: step.onTimeout,
        }
        break
      }
      case "wait.quorum": {
        kind = "quorum"
        state = {
          runId: opts.runId,
          workflowKey: opts.workflowKey,
          stepId,
          kind,
          targets: step.targets,
          where: step.where,
          required: step.required,
          expiresAt: opts.currentBlock + BigInt(step.timeoutBlocks),
          onMatch: step.onMatch,
          onTimeout: step.onTimeout,
        }
        break
      }
      case "wait.approval": {
        kind = "approval"
        state = {
          runId: opts.runId,
          workflowKey: opts.workflowKey,
          stepId,
          kind,
          approvers: step.approvers,
          required: step.required,
          expiresAt: opts.currentBlock + BigInt(step.timeoutBlocks),
          onMatch: step.onApprove,
          onTimeout: step.onTimeout,
        }
        break
      }
    }

    const createParams = waitpointToCreate({
      runId: opts.runId,
      workflow: opts.workflowKey,
      stepId,
      kind,
      target,
      worker: opts.worker,
      timeoutBlock: state.expiresAt,
      data: { onMatch: state.onMatch, onTimeout: state.onTimeout },
    })

    return { state, createParams }
  }

  async evaluate(wp: WaitpointState, ctx: WaitpointEvalContext): Promise<WaitpointResolution> {
    const nowSec = ctx.nowSec ?? Math.floor(Date.now() / 1000)

    if (wp.kind === "blocks") {
      if (ctx.currentBlock >= (wp.targetBlock ?? wp.expiresAt)) {
        return { status: "matched", nextStep: wp.onMatch, output: { block: ctx.currentBlock.toString() } }
      }
      return { status: "waiting" }
    }

    if (wp.kind === "until") {
      if (nowSec >= (wp.targetTimestampSec ?? 0)) {
        return { status: "matched", nextStep: wp.onMatch, output: { timestampSec: nowSec } }
      }
      return { status: "waiting" }
    }

    if (wp.kind === "entity" && wp.target && wp.where && ctx.getEntity) {
      const entity = await ctx.getEntity(wp.target)
      if (entity && evaluateExpr(wp.where, entity)) {
        return { status: "matched", nextStep: wp.onMatch, output: { entityKey: wp.target, matchedAtBlock: ctx.currentBlock.toString() } }
      }
      if (ctx.currentBlock >= wp.expiresAt) {
        return { status: "timed_out", nextStep: wp.onTimeout, output: { reason: "entity waitpoint TTL expired" } }
      }
      return { status: "waiting" }
    }

    if (wp.kind === "quorum" && wp.targets && wp.required && ctx.getEntity) {
      const matched: Hex[] = []
      for (const k of wp.targets) {
        const entity = await ctx.getEntity(k)
        if (!entity) continue
        if (!wp.where || evaluateExpr(wp.where, entity)) matched.push(k)
      }
      if (matched.length >= wp.required) {
        return { status: "matched", nextStep: wp.onMatch, output: { matchedCount: matched.length, required: wp.required, matched } }
      }
      if (ctx.currentBlock >= wp.expiresAt) {
        return { status: "timed_out", nextStep: wp.onTimeout, output: { matchedCount: matched.length, required: wp.required, reason: "quorum TTL expired" } }
      }
      return { status: "waiting" }
    }

    if (wp.kind === "approval" && wp.approvers && wp.required) {
      const allowed = new Set(wp.approvers.map((a) => a.toLowerCase()))
      const msg = approvalMessage({ runId: wp.runId, stepId: wp.stepId, workflowKey: wp.workflowKey })
      const approved = new Set<string>()
      for (const s of ctx.signatures ?? []) {
        if (s.address) {
          const addr = s.address.toLowerCase()
          if (!allowed.has(addr)) continue
          const ok = await verifyMessage({ address: s.address, message: msg, signature: s.signature }).catch(() => false)
          if (ok) approved.add(addr)
        } else {
          // Verify against each allowlisted approver address.
          for (const candidate of wp.approvers) {
            const addr = candidate.toLowerCase()
            if (approved.has(addr)) continue
            const ok = await verifyMessage({ address: candidate, message: msg, signature: s.signature }).catch(() => false)
            if (ok) {
              approved.add(addr)
              break
            }
          }
        }
      }
      if (approved.size >= wp.required) {
        return { status: "matched", nextStep: wp.onMatch, output: { approvals: [...approved], required: wp.required } }
      }
      if (ctx.currentBlock >= wp.expiresAt) {
        return { status: "timed_out", nextStep: wp.onTimeout, output: { approvals: [...approved], required: wp.required, reason: "approval TTL expired" } }
      }
      return { status: "waiting" }
    }

    if (ctx.currentBlock >= wp.expiresAt) {
      return { status: "timed_out", nextStep: wp.onTimeout, output: { reason: "waitpoint expired" } }
    }
    return { status: "waiting" }
  }
}
