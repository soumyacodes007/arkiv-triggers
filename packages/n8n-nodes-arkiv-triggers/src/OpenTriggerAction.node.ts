// n8n Action node for OpenTrigger (`arkiv-triggers`):
// Exposes createRule, createWorkflow, pauseWorkflow, sealSecret (sealed:v2 with AAD), and listReceipts.

import type { Hex } from "viem"
import type { RuleInput } from "../../../src/schema"
import type { WorkflowDefinitionV2 } from "../../../src/schema-v2"
import { type SealAad, sealForWorkerV2 } from "../../../src/seal"

export type OpenTriggerActionOp =
  | "createRule"
  | "createWorkflow"
  | "pauseWorkflow"
  | "sealSecret"
  | "listReceipts"

export const OPEN_TRIGGER_ACTION_DESCRIPTION = {
  displayName: "OpenTrigger Action",
  name: "openTriggerAction",
  group: ["transform"],
  version: 1,
  description: "Create/pause Arkiv triggers & workflows, seal secrets with AAD, or query execution receipts.",
  defaults: { name: "OpenTrigger Action" },
  inputs: ["main"],
  outputs: ["main"],
  properties: [
    {
      displayName: "Operation",
      name: "operation",
      type: "options",
      options: [
        { name: "Create Rule", value: "createRule" },
        { name: "Create Workflow", value: "createWorkflow" },
        { name: "Pause Workflow", value: "pauseWorkflow" },
        { name: "Seal Secret (v2 AAD)", value: "sealSecret" },
        { name: "List Receipts", value: "listReceipts" },
      ],
      default: "sealSecret",
    },
  ],
} as const

export type ActionNodeClient = {
  createRule: (input: RuleInput) => Promise<{ key: Hex; txHash: Hex }>
  createWorkflow: (def: WorkflowDefinitionV2) => Promise<{ key: Hex; txHash: Hex }>
  pauseWorkflow: (key: Hex, paused?: boolean) => Promise<{ txHash: Hex }>
  listReceipts: (filter?: { rule?: Hex; creator?: Hex }) => Promise<unknown[]>
}

export async function executeActionNode(
  operation: OpenTriggerActionOp,
  params: Record<string, unknown>,
  client?: ActionNodeClient,
): Promise<unknown> {
  if (operation === "sealSecret") {
    const plaintext = String(params.plaintext ?? "")
    const workerSealKey = String(params.workerSealKey ?? "") as Hex
    const aad = params.aad as SealAad | undefined
    if (!plaintext) throw new Error("plaintext is required")
    if (!workerSealKey) throw new Error("workerSealKey is required")
    if (!aad?.creator || !aad?.worker || !aad?.field) throw new Error("aad ({ creator, worker, field }) is required")
    return { sealed: sealForWorkerV2(plaintext, workerSealKey, aad) }
  }

  if (!client) throw new Error(`client is required for operation "${operation}"`)
  switch (operation) {
    case "createRule":
      return client.createRule(params.rule as RuleInput)
    case "createWorkflow":
      return client.createWorkflow(params.workflow as WorkflowDefinitionV2)
    case "pauseWorkflow":
      return client.pauseWorkflow(params.key as Hex, params.paused !== false)
    case "listReceipts":
      return { receipts: await client.listReceipts({ rule: params.rule as Hex | undefined, creator: params.creator as Hex | undefined }) }
  }
}
