"use client"

import type { RuleWithStatus, BlockClock } from "arkiv-triggers"
import { toDate as blockToDate } from "arkiv-triggers"
import { Copy, MoreHorizontal, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"

export const STATUS_LABEL: Record<RuleWithStatus["status"], { label: string; variant: "secondary" | "default" | "destructive" }> = {
  active: { label: "Scheduled", variant: "secondary" },
  fired: { label: "Delivered", variant: "default" },
  failed: { label: "Failed", variant: "destructive" },
}

/** The block a job is due at, as a readable date. */
export function scheduledBlock(r: RuleWithStatus): bigint | undefined {
  return r.deadline ?? (r.trigger.on === "block" ? r.trigger.fireAt : undefined)
}

export function formatBlockTime(block: bigint | undefined, clock: BlockClock | null): string {
  if (block === undefined || !clock) return "unknown"
  return blockToDate(block, clock).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

export function JobsTable({
  rules,
  clock,
  onOpen,
  onDuplicate,
  onDelete,
}: {
  rules: RuleWithStatus[]
  clock: BlockClock | null
  onOpen: (r: RuleWithStatus) => void
  onDuplicate: (r: RuleWithStatus) => void
  onDelete: (r: RuleWithStatus) => void
}) {
  return (
    <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <Table className="min-w-[640px]">
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Scheduled</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Last result</TableHead>
            <TableHead className="w-12 text-right">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rules.map((r) => {
            const s = STATUS_LABEL[r.status]
            const last = [...r.receipts].sort((a, b) => Number(b.createdAt - a.createdAt))[0]
            const name = r.name ?? "Untitled job"
            return (
              <TableRow key={r.key}>
                <TableCell className="font-medium">
                  <button
                    type="button"
                    onClick={() => onOpen(r)}
                    className="rounded-sm text-left underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    {name}
                  </button>
                </TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">{formatBlockTime(scheduledBlock(r), clock)}</TableCell>
                <TableCell>
                  <Badge variant={s.variant}>{s.label}</Badge>
                </TableCell>
                <TableCell className="text-sm">
                  {last ? (
                    <span>
                      {last.result.code !== undefined ? `HTTP ${last.result.code}` : last.status}
                      {last.result.latencyMs !== undefined && <span className="text-muted-foreground"> · {last.result.latencyMs} ms</span>}
                      {last.result.error && <span className="block text-xs text-destructive">{last.result.error}</span>}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">Not yet</span>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${name}`} />}
                    >
                      <MoreHorizontal aria-hidden />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => onDuplicate(r)}>
                        <Copy aria-hidden /> Duplicate job
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onClick={() => onDelete(r)}>
                        <Trash2 aria-hidden /> Delete job
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}
