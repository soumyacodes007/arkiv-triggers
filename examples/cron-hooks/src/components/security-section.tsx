"use client"

import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import type { WorkerInfo } from "arkiv-triggers"
import { Check, Copy, ShieldCheck } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Messages } from "@/components/schedule-job-dialog"
import { checkRule, readTriggers, shortHex } from "@/lib/arkiv"

export function SecuritySection() {
  return (
    <section className="grid gap-6">
      <div className="grid gap-1">
        <h2 className="text-xl font-semibold tracking-tight">Security</h2>
        <p className="text-sm text-muted-foreground">
          Cron Hooks has no server holding your jobs. Trust comes from signatures and from a public log anyone can
          read.
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="size-4" /> Who signs
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2 text-sm text-muted-foreground">
            <p>
              A worker signs every webhook body with its own wallet key (EIP-191). The signature travels in the{" "}
              <code className="font-mono text-foreground">x-trg-sig</code> header. Your receiver recovers the signer
              address from the signature and checks it against a list of workers you trust.
            </p>
            <p>
              The receiver does not act on the body until the signature checks out. Only then is the body parsed.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Never put secrets in a webhook URL</CardTitle>
            <CardDescription>Rules live on a public chain. Anyone can read a URL, a message or a name.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            <UrlChecker />
            <p className="text-sm text-muted-foreground">
              Keep secrets in your receiver instead. The worker only needs the public URL, and the signature check is
              what protects your endpoint.
            </p>
          </CardContent>
        </Card>

        <Card className="md:col-span-2">
          <CardHeader>
            <CardTitle>Choose trusted workers</CardTitle>
            <CardDescription>
              Workers announce themselves on Arkiv with heartbeats. Anyone can run one, so trust only the ones you
              recognise. Put the result in <code className="font-mono">TRUSTED_WORKERS</code> in the receiver&apos;s
              environment.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <WorkerList />
          </CardContent>
        </Card>

        <Card className="md:col-span-2">
          <CardHeader>
            <CardTitle>Every delivery is audited</CardTitle>
            <CardDescription>
              When a worker fires a job it writes a receipt entity to Arkiv, signed by the worker. Anyone can check
              a job&apos;s receipts: the status, the HTTP code, the latency and the signing worker. Deleting a job
              hides it from queries, but its history stays in the transaction data.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <ReceiverGuide />
            <VerifierTest />
          </CardContent>
        </Card>
      </div>
    </section>
  )
}

/** Live check of a webhook URL, using the SDK's own rules. Nothing is sent anywhere. */
function UrlChecker() {
  const [url, setUrl] = useState("")
  const check = useMemo(() => checkRule({ action: "webhook", url }), [url])
  return (
    <div className="grid gap-2">
      <Label htmlFor="sec-url">Try a URL</Label>
      <Input
        id="sec-url"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="https://hooks.example.com/hook?token=..."
        autoComplete="off"
      />
      {url ? <Messages errors={check.errors} warnings={check.warnings} /> : null}
      {url && check.errors.length === 0 && check.warnings.length === 0 && (
        <p className="text-xs text-emerald-600 dark:text-emerald-400">Looks fine: https and nothing secret-like.</p>
      )}
    </div>
  )
}

/** The workers on the network, with copy buttons so you can build TRUSTED_WORKERS. */
function WorkerList() {
  const [workers, setWorkers] = useState<WorkerInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    readTriggers()
      .listWorkers()
      .then((w) => {
        if (!cancelled) setWorkers(w)
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (error) return <p className="text-sm text-destructive">Could not list workers: {error}</p>
  if (!workers) return <p className="text-sm text-muted-foreground">Looking up workers on Arkiv...</p>
  if (workers.length === 0) return <p className="text-sm text-muted-foreground">No workers have announced themselves yet.</p>

  const online = workers.filter((w) => w.online)
  const envLine = `TRUSTED_WORKERS=${online.map((w) => w.worker).join(",")}`

  return (
    <div className="grid gap-4">
      <div className="grid gap-2">
        {workers.map((w) => (
          <div key={w.key} className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm">
            <code className="font-mono">{shortHex(w.worker)}</code>
            <Badge variant={w.online ? "default" : "outline"}>{w.online ? "online" : "offline"}</Badge>
            {w.operatorVerified && <Badge variant="secondary">operator verified</Badge>}
            <span className="text-xs text-muted-foreground">mode {w.mode}</span>
            <CopyButton value={w.worker} label="Copy address" className="ml-auto" />
          </div>
        ))}
      </div>
      <div className="grid gap-2">
        <p className="text-sm text-muted-foreground">Environment line for the receiver, built from the online workers:</p>
        <div className="flex items-start gap-2">
          <code className="block flex-1 break-all rounded-md bg-muted p-2 font-mono text-xs">{envLine}</code>
          <CopyButton value={envLine} label="Copy line" />
        </div>
      </div>
    </div>
  )
}

function CopyButton({ value, label, className }: { value: string; label: string; className?: string }) {
  const [done, setDone] = useState(false)
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={className}
      aria-label={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          setDone(true)
          setTimeout(() => setDone(false), 1500)
        } catch {
          toast.error("Could not copy. Select the text and copy it by hand.")
        }
      }}
    >
      {done ? <Check /> : <Copy />} {done ? "Copied" : label}
    </Button>
  )
}

/** Where a job should point. Set in an effect so server and client render the same HTML. */
function ReceiverGuide() {
  const [endpoint, setEndpoint] = useState("/api/hook")
  useEffect(() => {
    setEndpoint(`${window.location.origin}/api/hook`)
  }, [])
  return (
    <div className="grid gap-2">
      <p className="text-sm text-muted-foreground">
        To send a job to this app&apos;s receiver, paste this as the webhook URL. A public worker only calls public
        https hosts, so for a real test deploy the app or put a tunnel in front of it. A public worker will not reach
        localhost.
      </p>
      <div className="flex items-center gap-2">
        <code className="block flex-1 break-all rounded-md bg-muted p-2 font-mono text-xs">{endpoint}</code>
        <CopyButton value={endpoint} label="Copy URL" />
      </div>
    </div>
  )
}

/** Posts an unsigned body to the receiver. It must be refused with 401. */
function VerifierTest() {
  const [result, setResult] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function run() {
    setBusy(true)
    try {
      const res = await fetch("/api/hook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "unsigned-test", note: "no signature header on this request" }),
      })
      const text = await res.text()
      setResult(`HTTP ${res.status}: ${text}`)
    } catch (e) {
      setResult(`Request failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={run} disabled={busy}>
          Test the verifier
        </Button>
        <span className="text-sm text-muted-foreground">Sends an unsigned request. The receiver should refuse it.</span>
      </div>
      {result && <code className="block break-all rounded-md bg-muted p-2 font-mono text-xs">{result}</code>}
    </div>
  )
}
