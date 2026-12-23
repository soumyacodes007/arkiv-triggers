// OpenTrigger MCP Server (`arkiv-triggers-mcp`): JSON-RPC 2.0 server over stdio (or direct call).
// Exposes 6 tools for autonomous AI agents + `opentrigger://schemas/v2` resource.

import { createInterface } from "node:readline"
import type { Hex } from "viem"
import { DeliveryQueue, MAX_REPLAY_WINDOW_MS } from "../../../src/delivery/dlq"
import { applyMarginWei } from "../../../src/policy/gas-tank"
import { ACTION_KINDS_V2, type MonitorDefinitionV2, type WorkflowDefinitionV2, validateMonitor, validateWorkflow } from "../../../src/schema-v2"

export type JsonRpcRequest = {
  jsonrpc: "2.0"
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export type JsonRpcResponse = {
  jsonrpc: "2.0"
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string }
}

export type McpServerOptions = {
  maxExtendDays?: number
  defaultMarginBps?: number
  deliveryQueue?: DeliveryQueue
  listRuns?: (args: { workflowKey?: Hex; limit?: number }) => Promise<unknown[]>
  onCreateWorkflow?: (def: WorkflowDefinitionV2) => Promise<{ key?: Hex; deployed: boolean }>
  onCreateMonitor?: (def: MonitorDefinitionV2) => Promise<{ key?: Hex; deployed: boolean }>
}

export const MCP_TOOLS = [
  {
    name: "create_keepalive_workflow",
    description: "Build and validate a collection.expiring -> (optional archive.cold) -> additive arkiv.extend workflow to keep AI agent memory alive on Arkiv.",
    inputSchema: {
      type: "object",
      required: ["slug", "where", "leadBlocks", "extendDays"],
      properties: {
        slug: { type: "string" },
        name: { type: "string" },
        where: { type: "string" },
        leadBlocks: { type: "number" },
        extendDays: { type: "number" },
        archiveDestination: { type: "string" },
      },
    },
  },
  {
    name: "create_waitpoint_rule",
    description: "Build and validate a durable wait.entity TTL waitpoint workflow that wakes an agent webhook on match or timeout (rejects plaintext secrets).",
    inputSchema: {
      type: "object",
      required: ["slug", "target", "wherePath", "whereValue", "timeoutBlocks", "callbackUrl"],
      properties: {
        slug: { type: "string" },
        target: { type: "string" },
        wherePath: { type: "string" },
        whereValue: {},
        timeoutBlocks: { type: "number" },
        callbackUrl: { type: "string" },
      },
    },
  },
  {
    name: "create_anomaly_monitor",
    description: "Build and validate a sliding-window anomaly monitor with cooldown and alert digesting.",
    inputSchema: {
      type: "object",
      required: ["slug", "event", "threshold", "windowBlocks"],
      properties: {
        slug: { type: "string" },
        name: { type: "string" },
        event: { type: "string" },
        threshold: { type: "number" },
        windowBlocks: { type: "number" },
        severity: { type: "string", enum: ["info", "warning", "critical"] },
        cooldownSec: { type: "number" },
      },
    },
  },
  {
    name: "inspect_run_timeline",
    description: "Inspect recent workflow run history and verifiable receipts (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        workflowKey: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "replay_dlq",
    description: "Replay failed DLQ webhook deliveries inside a [sinceIso, untilIso] window (<= 14 days), excluding already-succeeded events.",
    inputSchema: {
      type: "object",
      required: ["sinceIso", "untilIso"],
      properties: {
        tenantId: { type: "string" },
        workflowKey: { type: "string" },
        sinceIso: { type: "string" },
        untilIso: { type: "string" },
      },
    },
  },
  {
    name: "estimate_workflow_gas",
    description: "Estimate GLM gas cost per execution and recommended Prepaid Gas Tank reserve including margin.",
    inputSchema: {
      type: "object",
      required: ["actions", "runsPerDay"],
      properties: {
        actions: { type: "array", items: { type: "string" } },
        runsPerDay: { type: "number" },
        receiptMode: { type: "string", enum: ["onchain", "signed"] },
      },
    },
  },
] as const

const BASE_GAS_WEI_BY_ACTION: Record<string, bigint> = {
  "arkiv.extend": 80_000_000_000_000n,
  "arkiv.create": 120_000_000_000_000n,
  "arkiv.patch": 60_000_000_000_000n,
  "arkiv.delete": 40_000_000_000_000n,
  "arkiv.receipt": 50_000_000_000_000n,
  "archive.cold": 10_000_000_000_000n,
  "webhook.http": 0n,
  "notify.telegram": 0n,
  "notify.discord": 0n,
  "notify.slack": 0n,
  "notify.pagerduty": 0n,
}

const SECRET_IN_URL_RE = /(token|secret|key|password|sig)=|hooks\.slack\.com|discord(app)?\.com\/api\/webhooks/i

export class OpenTriggerMcpServer {
  readonly #maxExtendDays: number
  readonly #marginBps: number

  constructor(private readonly opts: McpServerOptions = {}) {
    this.#maxExtendDays = opts.maxExtendDays ?? 90
    this.#marginBps = opts.defaultMarginBps ?? 2000
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null

    if (req.method === "notifications/initialized") return null

    if (req.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          serverInfo: { name: "arkiv-triggers-mcp", version: "0.4.0" },
          capabilities: { tools: {}, resources: {} },
        },
      }
    }

    if (req.method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } }
    }

    if (req.method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: "opentrigger://schemas/v2",
              name: "OpenTrigger v2 Workflow & Monitor Schema",
              mimeType: "application/json",
            },
          ],
        },
      }
    }

    if (req.method === "resources/read") {
      const uri = String(req.params?.uri ?? "")
      if (uri !== "opentrigger://schemas/v2") {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } }
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify({
                version: 2,
                actions: ACTION_KINDS_V2,
                expressionOps: ["eq", "neq", "gt", "gte", "lt", "lte", "in", "contains", "startsWith", "matches", "exists"],
                combinators: ["all", "any", "not"],
                receiptModes: ["onchain", "signed"],
                maxExtendDays: this.#maxExtendDays,
              }),
            },
          ],
        },
      }
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "")
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>
      try {
        const payload = await this.#callTool(name, args)
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] },
        }
      } catch (e) {
        return {
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: (e as Error).message }] },
        }
      }
    }

    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } }
  }

  async #callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "create_keepalive_workflow": {
        const extendDays = Number(args.extendDays)
        if (!(extendDays > 0) || extendDays > this.#maxExtendDays) {
          throw new Error(`extendDays must be between 1 and ${this.#maxExtendDays}`)
        }
        const steps: WorkflowDefinitionV2["steps"] = args.archiveDestination
          ? {
              snapshot: { kind: "action", action: "archive.cold", destination: String(args.archiveDestination), next: "extend" },
              extend: { kind: "action", action: "arkiv.extend", params: { mode: "additive", days: extendDays } },
            }
          : {
              extend: { kind: "action", action: "arkiv.extend", params: { mode: "additive", days: extendDays } },
            }
        const def: WorkflowDefinitionV2 = {
          slug: String(args.slug),
          name: String(args.name ?? `Keep-Alive ${args.slug}`),
          version: 1,
          trigger: { kind: "collection.expiring", where: String(args.where), leadBlocks: Number(args.leadBlocks) },
          entryStepId: args.archiveDestination ? "snapshot" : "extend",
          guardrails: { maxExtendDays: this.#maxExtendDays },
          steps,
          source: "mcp",
        }
        validateWorkflow(def)
        const deployed = this.opts.onCreateWorkflow ? await this.opts.onCreateWorkflow(def) : { deployed: false }
        return { ok: true, workflow: def, ...deployed }
      }

      case "create_waitpoint_rule": {
        const callbackUrl = String(args.callbackUrl ?? "")
        if (!callbackUrl.startsWith("https://")) throw new Error("callbackUrl must use https://")
        if (SECRET_IN_URL_RE.test(callbackUrl)) throw new Error("callbackUrl must not contain plaintext secrets; seal it or reference a Connection")
        const def: WorkflowDefinitionV2 = {
          slug: String(args.slug),
          name: `Waitpoint ${args.slug}`,
          version: 1,
          trigger: { kind: "webhook.inbound" },
          entryStepId: "wait",
          steps: {
            wait: {
              kind: "wait.entity",
              target: String(args.target) as Hex,
              where: { path: String(args.wherePath), op: "eq", value: args.whereValue },
              timeoutBlocks: Number(args.timeoutBlocks),
              onMatch: "wake_match",
              onTimeout: "wake_timeout",
            },
            wake_match: { kind: "action", action: "webhook.http", params: { url: callbackUrl, status: "matched" } },
            wake_timeout: { kind: "action", action: "webhook.http", params: { url: callbackUrl, status: "timed_out" } },
          },
          source: "mcp",
        }
        validateWorkflow(def)
        const deployed = this.opts.onCreateWorkflow ? await this.opts.onCreateWorkflow(def) : { deployed: false }
        return { ok: true, workflow: def, ...deployed }
      }

      case "create_anomaly_monitor": {
        const def: MonitorDefinitionV2 = {
          slug: String(args.slug),
          name: String(args.name ?? `Anomaly ${args.slug}`),
          severity: (args.severity as MonitorDefinitionV2["severity"]) ?? "warning",
          cooldownSec: Number(args.cooldownSec ?? 300),
          digest: { windowSec: 60, maxBatch: 100 },
          watch: {
            kind: "monitor.anomaly",
            event: String(args.event),
            threshold: Number(args.threshold),
            windowBlocks: Number(args.windowBlocks),
          },
        }
        validateMonitor(def)
        const deployed = this.opts.onCreateMonitor ? await this.opts.onCreateMonitor(def) : { deployed: false }
        return { ok: true, monitor: def, ...deployed }
      }

      case "inspect_run_timeline": {
        const runs = this.opts.listRuns
          ? await this.opts.listRuns({ workflowKey: args.workflowKey as Hex | undefined, limit: Number(args.limit ?? 20) })
          : []
        return { ok: true, count: runs.length, runs }
      }

      case "replay_dlq": {
        const sinceMs = Date.parse(String(args.sinceIso))
        const untilMs = Date.parse(String(args.untilIso))
        if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs)) throw new Error("invalid ISO timestamps")
        if (untilMs - sinceMs > MAX_REPLAY_WINDOW_MS) throw new Error("replay window cannot exceed 14 days")
        if (!this.opts.deliveryQueue) {
          return { ok: true, dryRun: true, sinceMs, untilMs, queued: 0 }
        }
        const res = await this.opts.deliveryQueue.replayWindow({
          tenantId: args.tenantId ? String(args.tenantId) : undefined,
          workflowKey: args.workflowKey ? String(args.workflowKey) : undefined,
          sinceMs,
          untilMs,
        })
        return { ok: true, ...res }
      }

      case "estimate_workflow_gas": {
        const actions = Array.isArray(args.actions) ? args.actions.map(String) : []
        const runsPerDay = Math.max(0, Number(args.runsPerDay ?? 0))
        const receiptMode = args.receiptMode === "signed" ? "signed" : "onchain"
        let basePerRun = receiptMode === "onchain" ? 50_000_000_000_000n : 200_000_000_000n // amortized hourly Merkle anchor
        for (const a of actions) basePerRun += BASE_GAS_WEI_BY_ACTION[a] ?? 0n
        const chargedPerRun = applyMarginWei(basePerRun, this.#marginBps)
        const monthlyRuns = BigInt(Math.round(runsPerDay * 30))
        return {
          ok: true,
          receiptMode,
          marginBps: this.#marginBps,
          baseGasPerRunWei: basePerRun.toString(),
          estimatedChargePerRunWei: chargedPerRun.toString(),
          recommendedMonthlyReserveWei: (chargedPerRun * monthlyRuns).toString(),
        }
      }

      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  }
}

/** Runs the MCP server over newline-delimited JSON-RPC 2.0 on stdin/stdout. */
export function runStdioMcpServer(opts: McpServerOptions = {}): void {
  const server = new OpenTriggerMcpServer(opts)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on("line", (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    void (async () => {
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest
        const res = await server.handleRequest(req)
        if (res) process.stdout.write(JSON.stringify(res) + "\n")
      } catch (e) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: (e as Error).message } }) + "\n")
      }
    })()
  })
}
