"use client"

import { useEffect, useState } from "react"
import { formatEther } from "viem"
import { AlertTriangle, ExternalLink, Wallet } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { CopyButton } from "@/components/copy-button"
import { ConfirmDialog } from "@/components/confirm-dialog"
import { useWallet } from "@/components/wallet-provider"
import { arkivPublicClient, explorerAddress, FAUCET_URL, shortHex } from "@/lib/arkiv"
import { friendlyError } from "@/lib/errors"
import { getEthereum } from "@/lib/wallet"

export function WalletDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { active, sessionAddress, connectMetaMask, activateSession, forgetSession, disconnect } = useWallet()
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmForget, setConfirmForget] = useState(false)
  const hasInjected = typeof window !== "undefined" && !!getEthereum()

  async function onConnect() {
    setConnecting(true)
    setError(null)
    try {
      await connectMetaMask()
      onOpenChange(false)
    } catch (e) {
      setError(friendlyError(e))
    } finally {
      setConnecting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Wallet</DialogTitle>
          <DialogDescription>Choose who signs your jobs. Rules are public; keys never leave the wallet.</DialogDescription>
        </DialogHeader>

        {error && (
          <Alert variant="destructive">
            <AlertTriangle aria-hidden />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <section aria-labelledby="metamask-heading" className="grid gap-3 rounded-lg border p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 id="metamask-heading" className="font-medium">
              MetaMask
            </h3>
            {active?.source === "metamask" && <span className="text-xs text-emerald-600 dark:text-emerald-400">Active</span>}
          </div>
          <p className="text-sm text-muted-foreground">Your own wallet. You approve each transaction in it.</p>
          {hasInjected ? (
            <Button onClick={onConnect} disabled={connecting} className="justify-self-start">
              <Wallet aria-hidden /> {connecting ? "Waiting for MetaMask..." : "Connect MetaMask"}
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">
              No injected wallet found. Install{" "}
              <a className="underline underline-offset-4" href="https://metamask.io" target="_blank" rel="noreferrer">
                MetaMask
              </a>{" "}
              to use it.
            </p>
          )}
          {active?.source === "metamask" && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <code className="font-mono">{shortHex(active.address)}</code>
              <CopyButton value={active.address} label="Copy MetaMask address" />
              <Button variant="ghost" size="sm" onClick={() => disconnect()}>
                Disconnect
              </Button>
            </div>
          )}
        </section>

        <SessionSection
          sessionAddress={sessionAddress}
          isActive={active?.source === "session"}
          onUse={() => {
            activateSession()
            onOpenChange(false)
          }}
          onForget={() => setConfirmForget(true)}
        />

        <ConfirmDialog
          open={confirmForget}
          onOpenChange={setConfirmForget}
          title="Forget the session wallet?"
          description="The key is deleted from this browser. Any test GLM still in it is lost unless you saved the key elsewhere. Jobs already on Arkiv are not affected."
          confirmLabel="Forget key"
          onConfirm={() => {
            forgetSession()
            setConfirmForget(false)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

function SessionSection({
  sessionAddress,
  isActive,
  onUse,
  onForget,
}: {
  sessionAddress: `0x${string}` | null
  isActive: boolean
  onUse: () => void
  onForget: () => void
}) {
  const [balance, setBalance] = useState<bigint | null>(null)
  const [balanceError, setBalanceError] = useState<string | null>(null)

  useEffect(() => {
    if (!sessionAddress) return
    let cancelled = false
    arkivPublicClient()
      .getBalance({ address: sessionAddress })
      .then((b) => {
        if (!cancelled) setBalance(b)
      })
      .catch((e) => {
        if (!cancelled) setBalanceError(friendlyError(e))
      })
    return () => {
      cancelled = true
    }
  }, [sessionAddress])

  return (
    <section aria-labelledby="session-heading" className="grid gap-3 rounded-lg border p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 id="session-heading" className="font-medium">
          Session wallet
        </h3>
        {isActive && <span className="text-xs text-emerald-600 dark:text-emerald-400">Active</span>}
      </div>
      <p className="text-sm text-muted-foreground">
        A throwaway test key kept in this browser&apos;s storage. Anyone with access to this browser can read it. Use it
        for testnet only.
      </p>

      {sessionAddress ? (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">Address</span>
            <code className="font-mono break-all">{sessionAddress}</code>
            <CopyButton value={sessionAddress} label="Copy session address" />
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">Balance</span>
            <span className="font-medium tabular-nums" aria-live="polite">
              {balance !== null ? `${Number(formatEther(balance)).toLocaleString(undefined, { maximumFractionDigits: 4 })} GLM` : balanceError ?? "loading..."}
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" render={<a href={FAUCET_URL} target="_blank" rel="noreferrer" />}>
              Get test GLM <ExternalLink aria-hidden />
            </Button>
            <Button variant="outline" size="sm" render={<a href={explorerAddress(sessionAddress)} target="_blank" rel="noreferrer" />}>
              View on explorer <ExternalLink aria-hidden />
            </Button>
          </div>
          {balance === BigInt(0) && (
            <Alert>
              <AlertTriangle aria-hidden />
              <AlertTitle>No GLM yet</AlertTitle>
              <AlertDescription>Creating or deleting a job costs a little GLM. Get free test GLM first.</AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap gap-2">
            {!isActive && (
              <Button onClick={onUse} className="justify-self-start">
                Use session wallet
              </Button>
            )}
            <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={onForget}>
              Forget key
            </Button>
          </div>
        </div>
      ) : (
        <Button onClick={onUse} className="justify-self-start">
          Create session wallet
        </Button>
      )}
    </section>
  )
}
