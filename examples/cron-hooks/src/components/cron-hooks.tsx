"use client"

import { useState } from "react"
import { Wallet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { DeliveriesLog } from "@/components/deliveries-log"
import { JobsPanel } from "@/components/jobs-panel"
import { SecuritySection } from "@/components/security-section"
import { WalletDialog } from "@/components/wallet-dialog"
import { useWallet } from "@/components/wallet-provider"
import { shortHex } from "@/lib/arkiv"

export function CronHooks() {
  const { active } = useWallet()
  const [walletOpen, setWalletOpen] = useState(false)

  return (
    <div className="mx-auto grid w-full max-w-5xl gap-8 px-4 py-8 sm:py-10">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="grid min-w-0 gap-1">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Cron Hooks</h1>
          <p className="max-w-xl text-sm text-muted-foreground">
            Scheduled webhooks with no cron server. Jobs live on Arkiv Tiramisu. Every call is signed by a worker and
            leaves a receipt anyone can audit.
          </p>
        </div>
        <Button
          variant={active ? "outline" : "default"}
          onClick={() => setWalletOpen(true)}
          aria-label={active ? `Wallet ${active.address}, ${active.source === "session" ? "session wallet" : "MetaMask"}. Open wallet` : "Connect a wallet"}
        >
          {active ? (
            <>
              <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
              <code className="font-mono">{shortHex(active.address)}</code>
              <span className="text-muted-foreground">{active.source === "session" ? "session" : "MetaMask"}</span>
            </>
          ) : (
            <>
              <Wallet aria-hidden /> Connect wallet
            </>
          )}
        </Button>
      </header>

      <Tabs defaultValue="jobs" className="grid gap-6">
        <TabsList aria-label="Sections" className="w-full justify-start overflow-x-auto sm:w-auto">
          <TabsTrigger value="jobs">Jobs</TabsTrigger>
          <TabsTrigger value="deliveries">Deliveries</TabsTrigger>
          <TabsTrigger value="security">Security</TabsTrigger>
        </TabsList>
        <TabsContent value="jobs">
          <JobsPanel onConnect={() => setWalletOpen(true)} />
        </TabsContent>
        <TabsContent value="deliveries">
          <DeliveriesLog />
        </TabsContent>
        <TabsContent value="security">
          <SecuritySection />
        </TabsContent>
      </Tabs>

      <WalletDialog open={walletOpen} onOpenChange={setWalletOpen} />
    </div>
  )
}
