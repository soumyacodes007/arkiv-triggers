// Declarative GitOps configuration (`opentrigger.json`) inspired by OpenZeppelin Monitor's clean
// separation of networks, reusable destinations, monitors, and workflows.
// Browser-safe (zero node:* imports) so Studio Canvas `Code | Canvas` sync uses this exact validator.

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, type Hex } from "viem"
import {
  type MonitorDefinitionV2,
  type MonitorEntity,
  type WorkflowDefinitionV2,
  type WorkflowEntity,
  validateMonitor,
  validateWorkflow,
} from "./schema-v2"
import { type SealAad, type SealKeyProvider, openSealedAny } from "./seal"

export type SecretRef =
  | { type: "env"; value: string }
  | { type: "sealed"; worker: Hex; value: string }
  | { type: "vault"; path: string }

export type DestinationConfig =
  | {
      type: "webhook.http"
      url: string | SecretRef
      headers?: Record<string, string | SecretRef>
      payloadTemplate?: string
      retryPolicy?: { scheduleSec?: number[]; disableAfterHours?: number }
    }
  | { type: "notify.telegram"; chat: SecretRef; messageTemplate?: string }
  | { type: "notify.discord"; url: string | SecretRef; payloadTemplate?: string }
  | { type: "notify.slack"; url: string | SecretRef; payloadTemplate?: string }
  | { type: "notify.pagerduty"; routingKey: SecretRef }
  | { type: "archive.cold"; provider: "ipfs" | "s3" | "arweave"; bucket?: string; prefix?: string; endpoint?: string | SecretRef }

export type NetworkEntryConfig = {
  chainId: number
  rpcUrls: { url: string | SecretRef; weight: number }[]
  wsUrl?: string | SecretRef
  blockTimeMs?: number
  confirmationBlocks?: number
  recovery?: { enabled: boolean; maxBlockAge: number; maxBlocksPerRun: number }
}

export type OpenTriggerConfig = {
  $schema?: string
  version: 2
  app: string
  networks?: Record<string, NetworkEntryConfig>
  destinations?: Record<string, DestinationConfig>
  monitors?: MonitorDefinitionV2[]
  workflows?: WorkflowDefinitionV2[]
}

export type ConfigValidationResult =
  | { ok: true; config: OpenTriggerConfig; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] }

const SECRET_URL_RE = /(token|secret|key|password|sig)=|hooks\.slack\.com|discord(app)?\.com\/api\/webhooks/i

function isSecretRef(v: unknown): v is SecretRef {
  return !!v && typeof v === "object" && "type" in v && ["env", "sealed", "vault"].includes(String((v as any).type))
}

function destinationUsesEnvRef(d: DestinationConfig): boolean {
  if ("url" in d && isSecretRef(d.url) && d.url.type === "env") return true
  if ("chat" in d && d.chat.type === "env") return true
  if ("routingKey" in d && d.routingKey.type === "env") return true
  if ("endpoint" in d && isSecretRef(d.endpoint) && d.endpoint.type === "env") return true
  if (d.type === "webhook.http" && d.headers) {
    for (const h of Object.values(d.headers)) {
      if (isSecretRef(h) && h.type === "env") return true
    }
  }
  return false
}

/**
 * Validates an `opentrigger.json` document offline (used in CI PR gates, CLI `deploy`, and Studio Code tab).
 * In `mode: "public"`, rejects `"env"` SecretRefs referenced by any workflow/monitor targeting remote `worker: "any"`.
 */
export function validateOpenTriggerConfig(
  raw: unknown,
  opts: { mode?: "local" | "public" } = {},
): ConfigValidationResult {
  const mode = opts.mode ?? "public"
  const errors: string[] = []
  const warnings: string[] = []

  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["config must be a JSON object"], warnings }
  }
  const cfg = raw as Partial<OpenTriggerConfig>
  if (cfg.version !== 2) errors.push("config.version must be 2")
  if (!cfg.app || typeof cfg.app !== "string") errors.push("config.app is required")

  const destinations = cfg.destinations ?? {}
  for (const [name, dest] of Object.entries(destinations)) {
    if (!dest || typeof dest !== "object" || !dest.type) {
      errors.push(`destination "${name}" is missing type`)
      continue
    }
    if ("url" in dest && typeof dest.url === "string" && SECRET_URL_RE.test(dest.url)) {
      if (mode === "public") {
        errors.push(`destination "${name}" contains a plaintext secret-looking URL; use a sealed SecretRef or env ref (local only)`)
      } else {
        warnings.push(`destination "${name}" URL looks secret-bearing; never publish it to Arkiv`)
      }
    }
    if (dest.type === "notify.telegram" && dest.chat.type === "sealed" && !dest.chat.value.startsWith("sealed:")) {
      errors.push(`destination "${name}" sealed chat value must start with "sealed:v1:" or "sealed:v2:"`)
    }
  }

  const workflowSlugs = new Set<string>()
  const workflows = cfg.workflows ?? []
  for (const w of workflows) {
    if (workflowSlugs.has(w.slug)) errors.push(`duplicate workflow slug "${w.slug}"`)
    workflowSlugs.add(w.slug)
    try {
      const ws = validateWorkflow({ ...w, app: w.app ?? cfg.app })
      warnings.push(...ws)
    } catch (e) {
      errors.push(`workflow "${w.slug}": ${(e as Error).message}`)
      continue
    }
    const isPublic = (w.worker ?? "any") === "any"
    for (const [stepId, step] of Object.entries(w.steps)) {
      if (step.kind === "action" && step.destination) {
        const dest = destinations[step.destination]
        if (!dest) {
          errors.push(`workflow "${w.slug}" step "${stepId}" references unknown destination "${step.destination}"`)
        } else if (mode === "public" && isPublic && destinationUsesEnvRef(dest)) {
          errors.push(`workflow "${w.slug}" targets worker "any" but uses env-backed destination "${step.destination}"`)
        }
      }
    }
  }

  const monitorSlugs = new Set<string>()
  const monitors = cfg.monitors ?? []
  for (const m of monitors) {
    if (monitorSlugs.has(m.slug)) errors.push(`duplicate monitor slug "${m.slug}"`)
    monitorSlugs.add(m.slug)
    try {
      const ws = validateMonitor({ ...m, app: m.app ?? cfg.app })
      warnings.push(...ws)
    } catch (e) {
      errors.push(`monitor "${m.slug}": ${(e as Error).message}`)
      continue
    }
    if (m.workflowRef && !workflowSlugs.has(m.workflowRef)) {
      errors.push(`monitor "${m.slug}" references unknown workflowRef "${m.workflowRef}"`)
    }
    const isPublic = (m.worker ?? "any") === "any"
    for (const dName of m.notify ?? []) {
      const dest = destinations[dName]
      if (!dest) {
        errors.push(`monitor "${m.slug}" references unknown destination "${dName}"`)
      } else if (mode === "public" && isPublic && destinationUsesEnvRef(dest)) {
        errors.push(`monitor "${m.slug}" targets worker "any" but uses env-backed destination "${dName}"`)
      }
    }
  }

  if (errors.length) return { ok: false, errors, warnings }
  return { ok: true, config: cfg as OpenTriggerConfig, warnings }
}

/** Deterministic SHA-256 hash of a normalized JSON definition (for GitOps diffing). */
export function canonicalDefinitionHash(obj: unknown): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys)
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const val = (v as Record<string, unknown>)[k]
        if (val !== undefined) out[k] = sortKeys(val)
      }
      return out
    }
    return v
  }
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(sortKeys(obj)))))
}

export type DiffOp = "create" | "update" | "unchanged" | "orphan"
export type DiffItem = { slug: string; op: DiffOp; liveKey?: Hex; liveVersion?: number; nextHash?: string }

function workflowComparable(w: WorkflowDefinitionV2) {
  return {
    name: w.name,
    description: w.description,
    trigger: w.trigger,
    entryStepId: w.entryStepId,
    steps: w.steps,
    guardrails: w.guardrails,
    worker: (w.worker ?? "any").toLowerCase(),
    paused: !!w.paused,
    shadow: !!w.shadow,
    receiptMode: w.receiptMode ?? "onchain",
    onFailGlobal: w.onFailGlobal,
  }
}

function monitorComparable(m: MonitorDefinitionV2) {
  return {
    name: m.name,
    severity: m.severity,
    paused: !!m.paused,
    shadow: !!m.shadow,
    worker: (m.worker ?? "any").toLowerCase(),
    watch: m.watch,
    where: m.where,
    cooldownSec: m.cooldownSec,
    digest: m.digest,
    notify: m.notify,
    workflowRef: m.workflowRef,
  }
}

/** Computes a deterministic create / update / unchanged / orphan diff against live on-chain entities. */
export function diffConfig(
  config: OpenTriggerConfig,
  liveWorkflows: readonly WorkflowEntity[],
  liveMonitors: readonly MonitorEntity[],
): { workflows: DiffItem[]; monitors: DiffItem[] } {
  const wfOut: DiffItem[] = []
  const wfBySlug = new Map(liveWorkflows.map((w) => [w.slug, w]))
  const desiredWf = new Set<string>()

  for (const w of config.workflows ?? []) {
    desiredWf.add(w.slug)
    const live = wfBySlug.get(w.slug)
    const nextHash = canonicalDefinitionHash(workflowComparable(w))
    if (!live) wfOut.push({ slug: w.slug, op: "create", nextHash })
    else {
      const liveHash = canonicalDefinitionHash(workflowComparable(live))
      wfOut.push({
        slug: w.slug,
        op: liveHash === nextHash ? "unchanged" : "update",
        liveKey: live.key,
        liveVersion: live.version,
        nextHash,
      })
    }
  }
  for (const live of liveWorkflows) {
    if (!desiredWf.has(live.slug)) wfOut.push({ slug: live.slug, op: "orphan", liveKey: live.key, liveVersion: live.version })
  }

  const monOut: DiffItem[] = []
  const monBySlug = new Map(liveMonitors.map((m) => [m.slug, m]))
  const desiredMon = new Set<string>()

  for (const m of config.monitors ?? []) {
    desiredMon.add(m.slug)
    const live = monBySlug.get(m.slug)
    const nextHash = canonicalDefinitionHash(monitorComparable(m))
    if (!live) monOut.push({ slug: m.slug, op: "create", nextHash })
    else {
      const liveHash = canonicalDefinitionHash(monitorComparable(live))
      monOut.push({
        slug: m.slug,
        op: liveHash === nextHash ? "unchanged" : "update",
        liveKey: live.key,
        nextHash,
      })
    }
  }
  for (const live of liveMonitors) {
    if (!desiredMon.has(live.slug)) monOut.push({ slug: live.slug, op: "orphan", liveKey: live.key })
  }

  return { workflows: wfOut, monitors: monOut }
}

/** Resolves a SecretRef at runtime (env, sealed:v1/v2, or custom Vault callback). */
export async function resolveSecretRef(
  ref: string | SecretRef,
  ctx: {
    env?: Record<string, string | undefined>
    sealKeyProvider?: SealKeyProvider
    aad?: SealAad
    vault?: (path: string) => Promise<string | undefined>
  } = {},
): Promise<string> {
  if (typeof ref === "string") return ref
  switch (ref.type) {
    case "env": {
      const v = (ctx.env ?? (typeof process !== "undefined" ? process.env : {}))[ref.value]
      if (!v) throw new Error(`missing environment secret "${ref.value}"`)
      return v
    }
    case "sealed": {
      if (!ctx.sealKeyProvider) throw new Error("cannot open sealed SecretRef without SealKeyProvider")
      return openSealedAny(ref.value, ctx.sealKeyProvider, ctx.aad)
    }
    case "vault": {
      if (!ctx.vault) throw new Error(`cannot resolve vault secret "${ref.path}" without vault adapter`)
      const v = await ctx.vault(ref.path)
      if (!v) throw new Error(`vault secret "${ref.path}" not found`)
      return v
    }
  }
}
