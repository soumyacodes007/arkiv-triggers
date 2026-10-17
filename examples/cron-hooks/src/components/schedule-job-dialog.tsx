"use client"

import { useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { validateRule, type RuleInput } from "arkiv-triggers"
import { AlertTriangle, CalendarClock, XCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { checkRule, toLocalInput, writeTriggers } from "@/lib/arkiv"
import { getEthereum } from "@/lib/wallet"

const MIN_LEAD_MS = 60_000 // a job must be at least a minute away, so the worker can claim it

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

export function ScheduleJobDialog({ address, onCreated }: { address: `0x${string}`; onCreated: () => void }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("")
  const [url, setUrl] = useState("")
  const [message, setMessage] = useState("{rule} fired at {time}")
  const [when, setWhen] = useState("")
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const messageRef = useRef<HTMLTextAreaElement>(null)

  // Live checks: the SDK's own validation and warnings, recomputed on every keystroke.
  const check = useMemo(
    () => checkRule({ action: "webhook", name: name || undefined, url, message: message || undefined }),
    [name, url, message],
  )

  const whenDate = when ? new Date(when) : null
  const whenError =
    !whenDate || Number.isNaN(whenDate.getTime())
      ? "Pick a date and time"
      : whenDate.getTime() < Date.now() + MIN_LEAD_MS
        ? "Pick a time at least one minute from now"
        : null

  const canSubmit = !busy && check.errors.length === 0 && !whenError && url.length > 0

  function insertChip(chip: string) {
    const el = messageRef.current
    const start = el?.selectionStart ?? message.length
    const end = el?.selectionEnd ?? message.length
    const next = message.slice(0, start) + chip + message.slice(end)
    setMessage(next)
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(start + chip.length, start + chip.length)
    })
  }

  async function submit() {
    if (!whenDate) return
    setBusy(true)
    setSubmitError(null)
    try {
      const eth = getEthereum()
      if (!eth) throw new Error("No wallet found")
      const t = writeTriggers(eth, address)
      // The date becomes a block: the worker fires the job when the chain reaches it.
      const fireAt = await t.toBlock(whenDate)
      const input: RuleInput = {
        trigger: { on: "block", fireAt },
        action: "webhook",
        name: name || undefined,
        url,
        message: message || undefined,
        worker: "any",
        retries: 3,
      }
      validateRule(input) // throws with a readable reason; the wallet is not asked before this passes
      const { key } = await t.createRule(input)
      toast.success("Job scheduled", { description: `${key.slice(0, 10)}… is on Arkiv. Waiting for a worker.` })
      setOpen(false)
      setName("")
      setUrl("")
      setWhen("")
      onCreated()
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button>Schedule a job</Button>} />
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Schedule a job</DialogTitle>
          <DialogDescription>
            A public worker calls your webhook at the time you pick, signs the request, and writes a receipt to Arkiv.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          <div className="grid gap-2">
            <Label htmlFor="job-name">Name</Label>
            <Input id="job-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly report ping" />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="job-url">Webhook URL (https only)</Label>
            <Input
              id="job-url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/api/hook"
              autoComplete="off"
            />
            <Messages errors={check.errors} warnings={check.warnings} />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="job-message">Message</Label>
            <Textarea
              id="job-message"
              ref={messageRef}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={2}
            />
            <div className="flex gap-2">
              {["{rule}", "{time}"].map((chip) => (
                <Button key={chip} type="button" variant="outline" size="xs" onClick={() => insertChip(chip)}>
                  {chip}
                </Button>
              ))}
            </div>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="job-when">Fire at</Label>
            <Input id="job-when" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <Button key={p.label} type="button" variant="secondary" size="sm" onClick={() => setWhen(toLocalInput(p.at()))}>
                  <CalendarClock /> {p.label}
                </Button>
              ))}
            </div>
            {when && whenError && <p className="text-xs text-destructive">{whenError}</p>}
          </div>

          {submitError && <p className="text-sm text-destructive">{submitError}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={!canSubmit}>
            {busy ? "Waiting for wallet…" : "Sign and schedule"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Errors (block submit) and warnings (advice) from checkRule, shown under a field. */
export function Messages({ errors, warnings }: { errors: string[]; warnings: string[] }) {
  if (!errors.length && !warnings.length) return null
  return (
    <div className="grid gap-1 text-xs">
      {errors.map((e) => (
        <p key={e} className="flex items-start gap-1.5 text-destructive">
          <XCircle className="mt-px size-3.5 shrink-0" /> {e}
        </p>
      ))}
      {warnings.map((w) => (
        <p key={w} className="flex items-start gap-1.5 text-amber-600 dark:text-amber-400">
          <AlertTriangle className="mt-px size-3.5 shrink-0" /> {w}
        </p>
      ))}
    </div>
  )
}
