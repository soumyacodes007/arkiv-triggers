'use client'

import { useState } from 'react'
import { PERIODS, type Period } from '@/lib/arkiv'
import { Divider, Seg } from './ui'

const MAX_STATEMENT = 400

export function NewCanaryForm({
  signedIn,
  noGas,
  busy,
  onCreate,
}: {
  signedIn: boolean
  noGas: boolean
  busy: boolean
  onCreate: (input: { statement: string; period: Period; action: 'receipt' | 'webhook'; url?: string }) => void
}) {
  const [statement, setStatement] = useState('')
  const [periodId, setPeriodId] = useState('3m')
  const [action, setAction] = useState<'receipt' | 'webhook'>('receipt')
  const [url, setUrl] = useState('')
  const [touched, setTouched] = useState(false)

  const trimmed = statement.trim()
  const urlOk = /^https:\/\/\S+$/.test(url.trim())
  const reasons: string[] = []
  if (!signedIn) reasons.push('connect or create a wallet first')
  if (noGas) reasons.push('this wallet has no GLM for gas: use the faucet')
  if (!trimmed) reasons.push('write the public statement')
  if (action === 'webhook' && !urlOk) reasons.push('enter an https:// webhook URL, or choose RECEIPT')
  const disabled = busy || reasons.length > 0

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setTouched(true)
    if (disabled) return
    onCreate({
      statement: trimmed,
      period: PERIODS.find((p) => p.id === periodId) ?? PERIODS[0],
      action,
      url: action === 'webhook' ? url.trim() : undefined,
    })
    setStatement('')
  }

  return (
    <section className="box" aria-labelledby="new-h">
      <Divider>
        <span id="new-h">01 · NEW CANARY</span>
      </Divider>
      <p className="mute">
        The statement is public, and so is everything about the canary: its deadline, its rule and any receipt.
        Write only what you are willing to publish, and only what you would want readers to see when it lapses.
      </p>
      <form onSubmit={submit} noValidate>
        <label className="label" htmlFor="statement">
          Public statement
        </label>
        <textarea
          id="statement"
          className="input"
          rows={3}
          maxLength={MAX_STATEMENT}
          placeholder="As of today we have received no secret orders."
          value={statement}
          onChange={(e) => setStatement(e.target.value)}
          aria-describedby="statement-count"
        />
        <div id="statement-count" className="mute small right">
          {statement.length}/{MAX_STATEMENT}
        </div>

        <div className="top-gap">
          <Seg
            label="Check-in period"
            options={PERIODS.map((p) => ({ id: p.id, label: p.label }))}
            value={periodId}
            onChange={setPeriodId}
          />
          <p className="mute small top-gap">
            The canary lapses if you do not check in within this period. The period is also what each check-in resets it to.
          </p>
        </div>

        <div className="top-gap">
          <Seg
            label="When it lapses"
            options={[
              { id: 'receipt', label: 'RECEIPT (PUBLIC)' },
              { id: 'webhook', label: 'WEBHOOK' },
            ]}
            value={action}
            onChange={(v) => setAction(v as 'receipt' | 'webhook')}
          />
          <p className="mute small top-gap">
            A receipt is a signed entry on Arkiv written by a worker: the public signal, which anyone can verify. A
            webhook also POSTs a signed notice to an https URL of your choice, such as a newsroom endpoint.
          </p>
        </div>

        {action === 'webhook' && (
          <div className="top-gap">
            <label className="label" htmlFor="webhook-url">
              Webhook URL (https, public)
            </label>
            <input
              id="webhook-url"
              className="input"
              type="url"
              placeholder="https://newsroom.example/canary"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              aria-invalid={touched && !urlOk}
            />
          </div>
        )}

        <div className="top-gap">
          <button type="submit" className="btn primary" disabled={disabled} aria-describedby={reasons.length ? 'create-why' : undefined}>
            {busy ? 'Creating...' : 'Create canary'}
          </button>
          {reasons.length > 0 && (
            <p id="create-why" className="mute small top-gap">
              Disabled: {reasons.join(', ')}.
            </p>
          )}
        </div>
      </form>
    </section>
  )
}
