"use client"

import { useEffect, useState } from "react"
import type { AuditTrail, BlockClock, Receipt, RuleWithStatus } from "arkiv-triggers"
import { toDate as blockToDate } from "arkiv-triggers"
import { Copy, ExternalLink, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { CopyButton } from "@/components/copy-button"
import { STATUS_LABEL, scheduledBlock, formatBlockTime } from "@/components/jobs-table"
import { explorerAddress, readTriggers, shortHex } from "@/lib/arkiv"
import { friendlyError } from "@/lib/errors"

type Step = { key: string; at: string; title: string; detail: React.ReactNode }

export function JobDetailSheet({
  rule,
  clock,
  open,
  onOpenChange,
  onDuplicate,
  onDelete,
}: {
  rule: RuleWithStatus | null
  clock: BlockClock | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onDuplicate: (r: RuleWithStatus) => void
  onDelete: (r: RuleWithStatus) => void
}) {
  const [trail, setTrail] = useState<AuditTrail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const key = rule?.key

  useEffect(() => {
    if (!open || !key) return
    let cancelled = false
    readTriggers()
      .getRule(key)
      .then((t) => {
        if (!cancelled) {
          setTrail(t ?? null)
          setError(t ? null : "This job is no longer on Arkiv.")
        }
      })
      .catch((e) => {
        if (!cancelled) setError(friendlyError(e))
      })
    return () => {
      cancelled = true
    }
  }, [open, key])

  const fresh = trail && trail.rule.key === key ? trail : null
  const status = rule ? STATUS_LABEL[rule.status] : null

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2">
            {status && <Badge variant={status.variant}>{status.label}</Badge>}
          </div>
          <SheetTitle className="break-words">{rule?.name ?? "Untitled job"}</SheetTitle>
          <SheetDescription>Everything Arkiv knows about this job, from creation to delivery.</SheetDescription>
        </SheetHeader>

        {rule && (
          <div className="grid gap-6 px-4 pb-6">
            <dl className="grid gap-3 text-sm">
              <Field label="Webhook URL">
                <span className="break-all font-mono text-xs">{rule.url ?? "none"}</span>
              </Field>
              <Field label="Message">
                <span className="break-words">{rule.message ?? "none"}</span>
              </Field>
              <Field label="Scheduled">{formatBlockTime(scheduledBlock(rule), clock)}</Field>
              <Field label="Job key">
                <span className="flex items-center gap-2">
                  <code className="font-mono text-xs">{shortHex(rule.key)}</code>
                  <CopyButton value={rule.key} label="Copy job key" />
                </span>
              </Field>
            </dl>

            <section aria-labelledby="trail-heading" className="grid gap-3">
              <h3 id="trail-heading" className="font-medium">
                Audit trail
              </h3>
              {error && <p className="text-sm text-destructive">{error}</p>}
              {!fresh && !error && (
                <div className="grid gap-3" aria-busy="true" aria-label="Loading audit trail">
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-3/4" />
                </div>
              )}
              {fresh && <Timeline steps={buildSteps(fresh, clock)} />}
            </section>

            <div className="flex flex-wrap gap-2 border-t pt-4">
              <Button variant="outline" onClick={() => onDuplicate(rule)}>
                <Copy aria-hidden /> Duplicate job
              </Button>
              <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => onDelete(rule)}>
                <Trash2 aria-hidden /> Delete job
              </Button>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[8rem_1fr] sm:gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}

function buildSteps(t: AuditTrail, clock: BlockClock | null): Step[] {
  const at = (block: bigint) => (clock ? blockToDate(block, clock).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" }) : `block ${block}`)
  const steps: Step[] = [
    {
      key: `created-${t.rule.key}`,
      at: at(t.rule.createdAt),
      title: "Created",
      detail: <span>Rule written to Arkiv by your wallet.</span>,
    },
  ]
  for (const c of t.claims) {
    steps.push({
      key: `claim-${c.worker}-${c.expiresAt}`,
      at: at(c.expiresAt),
      title: "Claimed",
      detail: (
        <span>
          A worker took the job. Its 60-second lease runs until the block shown.{" "}
          <WorkerLink address={c.worker} />
        </span>
      ),
    })
  }
  for (const r of [...t.receipts].sort((a, b) => Number(a.createdAt - b.createdAt))) {
    steps.push({ key: `receipt-${r.key}`, at: at(r.createdAt), title: receiptTitle(r), detail: <ReceiptDetail r={r} /> })
  }
  if (t.receipts.length === 0 && t.status === "active") {
    steps.push({
      key: "waiting",
      at: t.deadline !== undefined ? at(t.deadline) : "pending",
      title: "Waiting for delivery",
      detail: <span className="text-muted-foreground">No worker has delivered this job yet.</span>,
    })
  }
  return steps
}

function receiptTitle(r: Receipt): string {
  if (r.status === "ok") return "Delivered"
  if (r.status === "failed") return "Delivery failed"
  return "Skipped"
}

function ReceiptDetail({ r }: { r: Receipt }) {
  return (
    <div className="grid gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={r.status === "ok" ? "default" : r.status === "failed" ? "destructive" : "secondary"}>{r.status}</Badge>
        {r.result.code !== undefined && <span>HTTP {r.result.code}</span>}
        {r.result.latencyMs !== undefined && <span className="text-muted-foreground">{r.result.latencyMs} ms</span>}
        {r.result.attempts !== undefined && <span className="text-muted-foreground">{r.result.attempts} attempt{r.result.attempts === 1 ? "" : "s"}</span>}
      </div>
      {r.result.error && <p className="text-xs text-destructive">{r.result.error}</p>}
      {r.reason && r.status !== "ok" && <p className="text-xs text-muted-foreground">{r.reason}</p>}
      <div className="text-xs text-muted-foreground">
        Worker: <WorkerLink address={r.worker} />
      </div>
    </div>
  )
}

function WorkerLink({ address }: { address: string }) {
  return (
    <a
      href={explorerAddress(address)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-mono underline underline-offset-4"
      aria-label={`Worker ${address} on the explorer, opens in a new tab`}
    >
      {shortHex(address)} <ExternalLink className="size-3" aria-hidden />
    </a>
  )
}

function Timeline({ steps }: { steps: Step[] }) {
  return (
    <ol className="relative grid gap-4 border-s ps-6">
      {steps.map((s) => (
        <li key={s.key} className="relative grid gap-1">
          <span aria-hidden className="absolute -start-[1.6rem] top-1.5 size-2.5 rounded-full bg-primary" />
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium">{s.title}</span>
            <time className="text-xs text-muted-foreground">{s.at}</time>
          </div>
          <div className="text-sm">{s.detail}</div>
        </li>
      ))}
    </ol>
  )
}
