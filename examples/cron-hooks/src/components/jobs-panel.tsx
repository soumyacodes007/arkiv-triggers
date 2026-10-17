"use client"

import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import type { BlockClock, RuleWithStatus } from "arkiv-triggers"
import type { Hex } from "viem"
import { CalendarPlus, Wallet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { ConfirmDialog } from "@/components/confirm-dialog"
import { JobDetailSheet } from "@/components/job-detail-sheet"
import { JobsTable } from "@/components/jobs-table"
import { ScheduleJobDialog, type JobSeed } from "@/components/schedule-job-dialog"
import { LiveIndicator } from "@/components/live-indicator"
import { useOnChainChange, useWallet } from "@/components/wallet-provider"
import { APP, readTriggers, withWriteQueue } from "@/lib/arkiv"
import type { BlockClock as Clock } from "arkiv-triggers"
import { friendlyError } from "@/lib/errors"

type Filter = "scheduled" | "delivered" | "failed"
const FILTER_STATUS: Record<Filter, RuleWithStatus["status"]> = { scheduled: "active", delivered: "fired", failed: "failed" }

type Loaded = { rules: RuleWithStatus[]; clock: Clock } | { error: string }

async function loadRules(address: `0x${string}`): Promise<Loaded> {
  try {
    const t = readTriggers()
    const [rules, clock] = await Promise.all([t.listRules({ creator: address, app: APP }), t.clock()])
    return { rules, clock }
  } catch (e) {
    return { error: friendlyError(e) }
  }
}

export function JobsPanel({ onConnect }: { onConnect: () => void }) {
  const { active, writer, live } = useWallet()
  const address = active?.address
  // Rules are stored with the account they belong to, so a switched account never shows the old list.
  const [data, setData] = useState<{ address: string; rules: RuleWithStatus[] } | null>(null)
  const rules = data && data.address === address ? data.rules : null
  const [clock, setClock] = useState<BlockClock | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>("scheduled")
  const [detailKey, setDetailKey] = useState<Hex | null>(null)
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [seed, setSeed] = useState<JobSeed | undefined>(undefined)
  const [deleteTarget, setDeleteTarget] = useState<RuleWithStatus | null>(null)
  const [deleting, setDeleting] = useState(false)

  // A counter that forces a reload. The fetch runs in the effect below, after an await.
  const [tick, setTick] = useState(0)
  const refresh = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    if (!address) return
    let cancelled = false
    loadRules(address).then((res) => {
      if (cancelled) return
      if ("error" in res) return setLoadError(res.error)
      setData({ address, rules: res.rules })
      setClock(res.clock)
      setLoadError(null)
    })
    return () => {
      cancelled = true
    }
  }, [address, tick])

  // Refresh from the shared live feed (receipts and new rules).
  useOnChainChange(refresh)

  async function confirmDelete() {
    const target = deleteTarget
    const w = writer()
    if (!target || !w || !address) return
    setDeleting(true)
    try {
      await withWriteQueue(address, () => w.deleteRule(target.key))
      toast.success("Job deleted", { description: "It is hidden from queries. Its history stays on Arkiv." })
      setDeleteTarget(null)
      refresh()
    } catch (e) {
      toast.error("Could not delete the job", { description: friendlyError(e) })
    } finally {
      setDeleting(false)
    }
  }

  function duplicate(r: RuleWithStatus) {
    setSeed({ name: `${r.name ?? "Untitled job"} (copy)`, url: r.url ?? "", message: r.message ?? "" })
    setScheduleOpen(true)
  }

  if (!address) {
    return (
      <EmptyState
        title="Connect a wallet to schedule jobs"
        body="Use MetaMask, or create a session wallet for testing. Your jobs appear here as soon as they are on Arkiv."
        action={
          <Button onClick={onConnect}>
            <Wallet aria-hidden /> Connect wallet
          </Button>
        }
      />
    )
  }

  const visible = (rules ?? []).filter((r) => r.status === FILTER_STATUS[filter])
  const counts = (status: RuleWithStatus["status"]) => (rules ?? []).filter((r) => r.status === status).length
  const detailRule = rules?.find((r) => r.key === detailKey) ?? null

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={filter} onValueChange={(v) => setFilter(v as Filter)}>
          <TabsList aria-label="Filter jobs by status">
            <TabsTrigger value="scheduled">
              Scheduled <span className="ms-1.5 text-muted-foreground tabular-nums">{rules ? counts("active") : ""}</span>
            </TabsTrigger>
            <TabsTrigger value="delivered">
              Delivered <span className="ms-1.5 text-muted-foreground tabular-nums">{rules ? counts("fired") : ""}</span>
            </TabsTrigger>
            <TabsTrigger value="failed">
              Failed <span className="ms-1.5 text-muted-foreground tabular-nums">{rules ? counts("failed") : ""}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-3">
          <LiveIndicator state={live} />
          <Button
            onClick={() => {
              setSeed(undefined)
              setScheduleOpen(true)
            }}
          >
            <CalendarPlus aria-hidden /> Schedule a job
          </Button>
        </div>
      </div>

      {loadError && (
        <Alert variant="destructive">
          <AlertTitle>Could not load your jobs</AlertTitle>
          <AlertDescription>
            {loadError}{" "}
            <button type="button" className="underline underline-offset-4" onClick={() => refresh()}>
              Try again
            </button>
          </AlertDescription>
        </Alert>
      )}

      {!rules && !loadError && <TableSkeleton />}

      {rules && visible.length === 0 && (
        <EmptyState
          title={rules.length === 0 ? "No jobs yet" : `No ${filter} jobs`}
          body={
            rules.length === 0
              ? "Schedule your first webhook call. It is signed by a worker and recorded on Arkiv."
              : filter === "scheduled"
                ? "Nothing is waiting to fire. Schedule a new job, or check the other tabs."
                : `Jobs show up here once a worker has ${filter === "delivered" ? "delivered" : "failed"} them.`
          }
          action={
            rules.length === 0 ? (
              <Button
                onClick={() => {
                  setSeed(undefined)
                  setScheduleOpen(true)
                }}
              >
                <CalendarPlus aria-hidden /> Schedule a job
              </Button>
            ) : null
          }
        />
      )}

      {rules && visible.length > 0 && (
        <JobsTable
          rules={visible}
          clock={clock}
          onOpen={(r) => setDetailKey(r.key)}
          onDuplicate={duplicate}
          onDelete={(r) => setDeleteTarget(r)}
        />
      )}

      <ScheduleJobDialog
        key={seed ? `seed-${seed.name}` : "fresh"}
        open={scheduleOpen}
        onOpenChange={setScheduleOpen}
        seed={seed}
        onCreated={() => refresh()}
      />

      <JobDetailSheet
        rule={detailRule}
        clock={clock}
        open={detailRule !== null}
        onOpenChange={(o) => !o && setDetailKey(null)}
        onDuplicate={(r) => {
          setDetailKey(null)
          duplicate(r)
        }}
        onDelete={(r) => setDeleteTarget(r)}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title={`Delete "${deleteTarget?.name ?? "this job"}"?`}
        description="The job is hidden from queries and will not fire. Its history stays in Arkiv transaction data. Deleting costs a little GLM."
        confirmLabel="Delete job"
        busy={deleting}
        onConfirm={confirmDelete}
      />
    </div>
  )
}

function TableSkeleton() {
  return (
    <div className="grid gap-3" aria-busy="true" aria-label="Loading jobs">
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="grid grid-cols-[1fr_auto] items-center gap-4 rounded-md border p-4 sm:grid-cols-[2fr_2fr_1fr_auto]">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="hidden h-4 w-2/3 sm:block" />
          <Skeleton className="hidden h-5 w-16 sm:block" />
          <Skeleton className="size-8" />
        </div>
      ))}
    </div>
  )
}

export function EmptyState({ title, body, action }: { title: string; body: string; action?: React.ReactNode }) {
  return (
    <div className="grid place-items-center gap-3 rounded-lg border border-dashed p-8 text-center">
      <div className="grid gap-1">
        <h3 className="font-medium">{title}</h3>
        <p className="max-w-md text-sm text-muted-foreground">{body}</p>
      </div>
      {action}
    </div>
  )
}
