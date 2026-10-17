"use client"

import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { toDate as blockToDate, type RuleWithStatus, type BlockClock } from "arkiv-triggers"
import { Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { APP, readTriggers, writeTriggers } from "@/lib/arkiv"
import { getEthereum } from "@/lib/wallet"

const STATUS: Record<RuleWithStatus["status"], { label: string; variant: "secondary" | "default" | "destructive" }> = {
  active: { label: "Scheduled", variant: "secondary" },
  fired: { label: "Fired", variant: "default" },
  failed: { label: "Failed", variant: "destructive" },
}

export function JobsTable({ address, refreshKey }: { address: `0x${string}`; refreshKey: number }) {
  const [rules, setRules] = useState<RuleWithStatus[] | null>(null)
  const [clock, setClock] = useState<BlockClock | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [live, setLive] = useState<"live" | "reconnecting" | "off">("off")

  const load = useCallback(async () => {
    try {
      const t = readTriggers()
      const [list, c] = await Promise.all([t.listRules({ creator: address, app: APP }), t.clock()])
      setRules(list)
      setClock(c)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [address])

  // Initial load, and again whenever the parent asks (after a new job).
  useEffect(() => {
    load()
  }, [load, refreshKey])

  // Live updates: a receipt (a worker fired a job) or a new rule triggers a refresh.
  useEffect(() => {
    const stop = readTriggers().watch({
      creator: address,
      minIntervalMs: 8000,
      onReceipt: () => load(),
      onRule: () => load(),
      onStatus: setLive,
      onError: () => setLive("reconnecting"),
    })
    return () => stop()
  }, [address, load])

  async function remove(key: `0x${string}`) {
    if (!window.confirm("Delete this job? Its history stays in Arkiv transaction data.")) return
    try {
      const eth = getEthereum()
      if (!eth) throw new Error("No wallet found")
      await writeTriggers(eth, address).deleteRule(key)
      toast.success("Job deleted")
      load()
    } catch (e) {
      toast.error("Could not delete", { description: e instanceof Error ? e.message : String(e) })
    }
  }

  if (error) return <p className="text-sm text-destructive">Could not load jobs: {error}</p>
  if (!rules) return <p className="text-sm text-muted-foreground">Loading jobs from Arkiv…</p>
  if (rules.length === 0) {
    return <p className="text-sm text-muted-foreground">No jobs yet. Schedule one to see it here.</p>
  }

  return (
    <div className="grid gap-2">
      <p className="text-xs text-muted-foreground">
        {live === "live" ? "Live" : live === "reconnecting" ? "Reconnecting…" : "Connecting…"}
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Scheduled</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Last result</TableHead>
            <TableHead className="text-right">Action</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rules.map((r) => {
            const scheduledBlock = r.deadline ?? (r.trigger.on === "block" ? r.trigger.fireAt : undefined)
            const when = clock && scheduledBlock !== undefined ? blockToDate(scheduledBlock, clock).toLocaleString() : "unknown"
            // The newest receipt, which is what the table shows as the last result.
            const last = [...r.receipts].sort((a, b) => Number(b.createdAt - a.createdAt))[0]
            const s = STATUS[r.status]
            return (
              <TableRow key={r.key}>
                <TableCell className="font-medium">{r.name ?? "Untitled job"}</TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">{when}</TableCell>
                <TableCell>
                  <Badge variant={s.variant}>{s.label}</Badge>
                </TableCell>
                <TableCell className="text-sm">
                  {last ? (
                    <span>
                      {last.result.code !== undefined ? `HTTP ${last.result.code}` : last.status}
                      {last.result.latencyMs !== undefined && (
                        <span className="text-muted-foreground"> · {last.result.latencyMs} ms</span>
                      )}
                      {last.result.error && <span className="block text-xs text-destructive">{last.result.error}</span>}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">none yet</span>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  <Button variant="ghost" size="sm" onClick={() => remove(r.key)} aria-label="Delete job">
                    <Trash2 /> Delete
                  </Button>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}
