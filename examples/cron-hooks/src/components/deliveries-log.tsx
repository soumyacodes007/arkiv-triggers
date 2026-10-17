"use client"

import { useCallback, useEffect, useState } from "react"
import type { BlockClock, Receipt } from "arkiv-triggers"
import { toDate as blockToDate } from "arkiv-triggers"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { EmptyState } from "@/components/jobs-panel"
import { LiveIndicator } from "@/components/live-indicator"
import { useOnChainChange, useWallet } from "@/components/wallet-provider"
import { APP, explorerAddress, readTriggers, shortHex } from "@/lib/arkiv"
import { friendlyError } from "@/lib/errors"

type LogData = { receipts: Receipt[]; names: Map<string, string>; clock: BlockClock }
type LogResult = LogData | { error: string }

async function loadLog(address: `0x${string}`): Promise<LogResult> {
  try {
    const t = readTriggers()
    const [list, rules, clock] = await Promise.all([
      t.listReceipts({ creator: address }),
      t.listRules({ creator: address, app: APP }),
      t.clock(),
    ])
    return {
      receipts: [...list].sort((a, b) => Number(b.createdAt - a.createdAt)),
      names: new Map(rules.map((r) => [r.key, r.name ?? "Untitled job"])),
      clock,
    }
  } catch (e) {
    return { error: friendlyError(e) }
  }
}

/** Every receipt for this wallet's jobs, newest first. Each row is a signed entry written by a worker. */
export function DeliveriesLog() {
  const { active, live } = useWallet()
  const address = active?.address
  // Stored with the account they belong to, so a switched account never shows the old log.
  const [data, setData] = useState<{ address: string } & LogData | null>(null)
  const current = data && data.address === address ? data : null
  const receipts = current?.receipts ?? null
  const names = current?.names ?? new Map<string, string>()
  const clock = current?.clock ?? null
  const [error, setError] = useState<string | null>(null)

  const [tick, setTick] = useState(0)
  const refresh = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    if (!address) return
    let cancelled = false
    loadLog(address).then((res) => {
      if (cancelled) return
      if ("error" in res) return setError(res.error)
      setData({ address, ...res })
      setError(null)
    })
    return () => {
      cancelled = true
    }
  }, [address, tick])

  useOnChainChange(refresh)

  if (!address) {
    return (
      <EmptyState
        title="Connect a wallet to see deliveries"
        body="The log lists every signed receipt a worker wrote for your jobs, newest first."
      />
    )
  }

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">Signed receipts from workers, newest first. Anyone can check these on Arkiv.</p>
        <LiveIndicator state={live} />
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>Could not load deliveries</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {!receipts && !error && (
        <div className="grid gap-2" aria-busy="true" aria-label="Loading deliveries">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      )}

      {receipts && receipts.length === 0 && (
        <EmptyState
          title="No deliveries yet"
          body="A receipt appears here after a worker fires one of your jobs. Schedule a job on the Jobs tab to get started."
        />
      )}

      {receipts && receipts.length > 0 && (
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <Table className="min-w-[680px]">
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Job</TableHead>
                <TableHead>Result</TableHead>
                <TableHead>Latency</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Worker</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {receipts.map((r) => (
                <TableRow key={r.key}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {clock ? blockToDate(r.createdAt, clock).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : `block ${r.createdAt}`}
                  </TableCell>
                  <TableCell className="font-medium">{names.get(r.rule) ?? shortHex(r.rule)}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={r.status === "ok" ? "default" : r.status === "failed" ? "destructive" : "secondary"}>
                        {r.status === "ok" ? "Delivered" : r.status === "failed" ? "Failed" : "Skipped"}
                      </Badge>
                      {r.result.code !== undefined && <span className="text-sm">HTTP {r.result.code}</span>}
                    </div>
                    {r.result.error && <p className="mt-1 text-xs text-destructive">{r.result.error}</p>}
                  </TableCell>
                  <TableCell className="tabular-nums">{r.result.latencyMs !== undefined ? `${r.result.latencyMs} ms` : "-"}</TableCell>
                  <TableCell className="tabular-nums">{r.result.attempts ?? "-"}</TableCell>
                  <TableCell>
                    <a
                      href={explorerAddress(r.worker)}
                      target="_blank"
                      rel="noreferrer"
                      className="font-mono underline underline-offset-4"
                      aria-label={`Worker ${r.worker}, opens the explorer in a new tab`}
                    >
                      {shortHex(r.worker)}
                    </a>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}
