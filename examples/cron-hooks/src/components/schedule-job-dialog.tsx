"use client"

import { useEffect, useId, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { validateRule, type RuleInput } from "arkiv-triggers"
import { AlertTriangle, CalendarClock, XCircle } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { arkivPublicClient, checkRule, FAUCET_URL, toLocalInput, withWriteQueue } from "@/lib/arkiv"
import { friendlyError } from "@/lib/errors"
import { useWallet } from "@/components/wallet-provider"

const MIN_LEAD_MS = 60_000 // a job must be at least a minute away, so a worker can claim it in time

export type JobSeed = { name: string; url: string; message: string }

export function ScheduleJobDialog({
  open,
  onOpenChange,
  seed,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Pre-fills the form (used by "duplicate job"). */
  seed?: JobSeed
  onCreated: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        {/* The form is a child of the content, so it starts fresh each time the dialog opens. */}
        {open && <ScheduleForm seed={seed} onDone={() => onOpenChange(false)} onCreated={onCreated} />}
      </DialogContent>
    </Dialog>
  )
}

function ScheduleForm({ seed, onDone, onCreated }: { seed?: JobSeed; onDone: () => void; onCreated: () => void }) {
  const { active, writer } = useWallet()
  const ids = { name: useId(), url: useId(), message: useId(), when: useId(), hint: useId(), footer: useId() }
  const [name, setName] = useState(seed?.name ?? "")
  const [url, setUrl] = useState(seed?.url ?? "")
  const [message, setMessage] = useState(seed?.message ?? "{rule} fired at {time}")
  const [when, setWhen] = useState("")
  const [now] = useState(() => Date.now()) // fixed when the form opens, so the check is stable
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [balance, setBalance] = useState<bigint | null>(null)
  const messageRef = useRef<HTMLTextAreaElement>(null)
  const address = active?.address

  // Balance decides whether a transaction can be paid for. Unknown (null) does not block the form.
  useEffect(() => {
    if (!address) return
    let cancelled = false
    arkivPublicClient()
      .getBalance({ address })
      .then((b) => {
        if (!cancelled) setBalance(b)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [address])

  const check = useMemo(
    () => checkRule({ action: "webhook", name: name || undefined, url, message: message || undefined }),
    [name, url, message],
  )

  const whenDate = when ? new Date(when) : null
  const whenError = !whenDate || Number.isNaN(whenDate.getTime())
    ? "Pick a date and time."
    : whenDate.getTime() < now + MIN_LEAD_MS
      ? "That time has passed or is too close. Pick a time at least a minute from now."
      : null

  // Every reason the button is disabled, in plain words, in the order a person would fix them.
  const reasons: string[] = []
  if (!active) reasons.push("Connect a wallet first (top right).")
  if (balance === BigInt(0)) reasons.push("This wallet has no GLM yet. Get free test GLM from the faucet.")
  if (!url) reasons.push("Enter the webhook URL.")
  else if (check.errors.length > 0) reasons.push(check.errors[0])
  if (!when || whenError) reasons.push(whenError ?? "Pick a date and time.")
  const canSubmit = reasons.length === 0 && !busy

  function insertChip(chip: string) {
    const el = messageRef.current
    const start = el?.selectionStart ?? message.length
    const end = el?.selectionEnd ?? message.length
    setMessage(message.slice(0, start) + chip + message.slice(end))
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(start + chip.length, start + chip.length)
    })
  }

  async function submit() {
    const w = writer()
    if (!w || !active || !whenDate) return
    setBusy(true)
    setSubmitError(null)
    try {
      // The date becomes the block the worker waits for. Rounded up, so it is never early.
      const fireAt = await w.toBlock(whenDate)
      const input: RuleInput = {
        trigger: { on: "block", fireAt },
        action: "webhook",
        name: name || undefined,
        url,
        message: message || undefined,
        worker: "any",
        retries: 3,
      }
      validateRule(input) // the wallet is not asked until the SDK's own checks pass
      const { key } = await withWriteQueue(active.address, () => w.createRule(input))
      toast.success("Job scheduled", { description: `${key.slice(0, 10)}… is on Arkiv and waiting for a worker.` })
      onCreated()
      onDone()
    } catch (e) {
      setSubmitError(friendlyError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{seed ? "Duplicate job" : "Schedule a job"}</DialogTitle>
        <DialogDescription>
          A public worker calls your webhook at the time you pick, signs the request, and writes a receipt to Arkiv.
        </DialogDescription>
      </DialogHeader>

      <div className="grid gap-4">
        <div className="grid gap-2">
          <Label htmlFor={ids.name}>Name</Label>
          <Input id={ids.name} value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly report ping" maxLength={80} />
        </div>

        <div className="grid gap-2">
          <Label htmlFor={ids.url}>Webhook URL (https only)</Label>
          <Input
            id={ids.url}
            type="url"
            inputMode="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/api/hook"
            autoComplete="off"
            aria-invalid={url.length > 0 && check.errors.length > 0}
            aria-describedby={ids.hint}
          />
          <Messages errors={url ? check.errors : []} warnings={check.warnings} id={ids.hint} />
        </div>

        <div className="grid gap-2">
          <Label htmlFor={ids.message}>Message</Label>
          <Textarea id={ids.message} ref={messageRef} value={message} onChange={(e) => setMessage(e.target.value)} rows={2} />
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Insert:</span>
            {["{rule}", "{time}"].map((chip) => (
              <Button key={chip} type="button" variant="outline" size="xs" onClick={() => insertChip(chip)} aria-label={`Insert ${chip} into the message`}>
                {chip}
              </Button>
            ))}
          </div>
        </div>

        <div className="grid gap-2">
          <Label htmlFor={ids.when}>Fire at</Label>
          <Input id={ids.when} type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-invalid={!!when && !!whenError} />
          <div className="flex flex-wrap gap-2">
            {PRESETS.map((p) => (
              <Button key={p.label} type="button" variant="secondary" size="sm" onClick={() => setWhen(toLocalInput(p.at()))}>
                <CalendarClock aria-hidden /> {p.label}
              </Button>
            ))}
          </div>
        </div>

        {balance === BigInt(0) && (
          <Alert>
            <AlertTriangle aria-hidden />
            <AlertDescription>
              This wallet has no GLM, so it cannot pay for the transaction.{" "}
              <a className="underline underline-offset-4" href={FAUCET_URL} target="_blank" rel="noreferrer">
                Get free test GLM
              </a>
              .
            </AlertDescription>
          </Alert>
        )}
        {submitError && (
          <Alert variant="destructive">
            <XCircle aria-hidden />
            <AlertDescription>{submitError}</AlertDescription>
          </Alert>
        )}
      </div>

      <DialogFooter className="flex-col gap-2 sm:flex-col sm:items-stretch">
        {!canSubmit && !busy && (
          <p id={ids.footer} className="text-xs text-muted-foreground">
            Cannot schedule yet: {reasons[0]}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={onDone}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={!canSubmit} aria-describedby={!canSubmit ? ids.footer : undefined}>
            {busy ? "Waiting for wallet..." : "Sign and schedule"}
          </Button>
        </div>
      </DialogFooter>
    </>
  )
}

const PRESETS: { label: string; at: () => Date }[] = [
  { label: "In 2 min", at: () => new Date(Date.now() + 2 * 60_000) },
  { label: "In 1 hour", at: () => new Date(Date.now() + 60 * 60_000) },
  {
    label: "Tomorrow 9:00",
    at: () => {
      const d = new Date()
      d.setDate(d.getDate() + 1)
      d.setHours(9, 0, 0, 0)
      return d
    },
  },
]

/** Errors (block submit) and warnings (advice) from checkRule, shown under a field. */
export function Messages({ errors, warnings, id }: { errors: string[]; warnings: string[]; id?: string }) {
  if (!errors.length && !warnings.length) return null
  return (
    <div id={id} className="grid gap-1 text-xs" role="status">
      {errors.map((e) => (
        <p key={e} className="flex items-start gap-1.5 text-destructive">
          <XCircle className="mt-px size-3.5 shrink-0" aria-hidden /> {e}
        </p>
      ))}
      {warnings.map((w) => (
        <p key={w} className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
          <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden /> {w}
        </p>
      ))}
    </div>
  )
}
