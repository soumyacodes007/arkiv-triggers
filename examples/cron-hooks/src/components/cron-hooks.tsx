"use client"

import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Wallet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { JobsTable } from "@/components/jobs-table"
import { ScheduleJobDialog } from "@/components/schedule-job-dialog"
import { SecuritySection } from "@/components/security-section"
import { shortHex } from "@/lib/arkiv"
import { connectWallet, getEthereum } from "@/lib/wallet"

export function CronHooks() {
  const [address, setAddress] = useState<`0x${string}` | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [connecting, setConnecting] = useState(false)

  // Follow account switches in the wallet. Only the address is kept, never a key.
  useEffect(() => {
    const eth = getEthereum()
    if (!eth?.on) return
    const onAccounts = (accounts: string[]) => setAddress((accounts[0] as `0x${string}`) ?? null)
    eth.on("accountsChanged", onAccounts)
    return () => eth.removeListener?.("accountsChanged", onAccounts)
  }, [])

  async function connect() {
    setConnecting(true)
    try {
      const { address } = await connectWallet()
      setAddress(address)
    } catch (e) {
      toast.error("Could not connect", { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setConnecting(false)
    }
  }

  return (
    <div className="mx-auto grid w-full max-w-5xl gap-10 px-4 py-10">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="grid gap-1">
          <h1 className="text-3xl font-semibold tracking-tight">Cron Hooks</h1>
          <p className="text-sm text-muted-foreground">
            Scheduled webhooks with no cron server. Jobs live on Arkiv Tiramisu; every call is signed and leaves a
            receipt anyone can audit.
          </p>
        </div>
        {address ? (
          <div className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
            <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
            <code className="font-mono">{shortHex(address)}</code>
          </div>
        ) : (
          <Button onClick={connect} disabled={connecting}>
            <Wallet /> {connecting ? "Connecting..." : "Connect wallet"}
          </Button>
        )}
      </header>

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-4">
          <div className="grid gap-1">
            <CardTitle>Jobs</CardTitle>
            <CardDescription>Your scheduled webhooks. Updates arrive live as workers fire them.</CardDescription>
          </div>
          {address ? (
            <ScheduleJobDialog address={address} onCreated={() => setRefreshKey((k) => k + 1)} />
          ) : null}
        </CardHeader>
        <CardContent>
          {address ? (
            <JobsTable address={address} refreshKey={refreshKey} />
          ) : (
            <p className="text-sm text-muted-foreground">
              Connect a wallet to schedule and manage your jobs. The Security section below works without one.
            </p>
          )}
        </CardContent>
      </Card>

      <SecuritySection />
    </div>
  )
}
