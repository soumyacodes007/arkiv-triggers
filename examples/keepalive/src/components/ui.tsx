'use client'

import { useState, type ReactNode } from 'react'
import { fmtBlock, fmtLeft, secondsUntil } from '@/lib/arkiv'

export type LiveState = 'live' | 'reconnecting' | 'off'

/** Segmented choice. Options can be disabled, with the reason shown beside the group. */
export function Seg({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string
  options: { id: string; label: string; disabled?: boolean; reason?: string }[]
  value: string
  onChange: (id: string) => void
  disabled?: boolean
}) {
  const reasons = options.filter((o) => o.disabled && o.reason).map((o) => `${o.label}: ${o.reason}`)
  return (
    <div>
      <div className="seg" role="group" aria-label={label}>
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            className={`btn ${value === o.id ? 'primary' : ''}`}
            onClick={() => onChange(o.id)}
            aria-pressed={value === o.id}
            disabled={disabled || o.disabled}
            title={o.disabled ? o.reason : undefined}
          >
            {o.label}
          </button>
        ))}
      </div>
      {reasons.length > 0 && <div className="mute small top-gap">{reasons.join(' · ')}</div>}
    </div>
  )
}

/** Copies text, then shows COPIED for a moment. `getText` runs on click, so it can read window.location. */
export function CopyButton({ getText, label, disabled }: { getText: () => string; label: string; disabled?: boolean }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(getText())
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  return (
    <button type="button" className="btn" onClick={copy} disabled={disabled} aria-live="polite">
      {copied ? 'Copied' : label}
    </button>
  )
}

export function StatusMark({ status }: { status: LiveState }) {
  const text = status === 'live' ? '■ LIVE' : status === 'reconnecting' ? '□ RECONNECTING' : '· OFFLINE'
  return (
    <span role="status" aria-live="polite" className="mono-num" title="Live updates from Arkiv">
      {text}
    </span>
  )
}

/** Big countdown to a block. The seconds are estimates: 2 seconds per block. */
export function TimeLeft({ deadline, now, blockSeconds }: { deadline: string; now?: bigint; blockSeconds: number }) {
  if (now === undefined) {
    return <div className="big" aria-label="Time left loading">--:--:--</div>
  }
  const secs = secondsUntil(deadline, now, blockSeconds)
  const blocks = Math.max(0, Math.round(secs / blockSeconds))
  if (secs <= 0) {
    return (
      <>
        <div className="big">00:00:00</div>
        <div className="mute">Lapsed at block {fmtBlock(deadline)}. Waiting for a worker to fire the rule.</div>
      </>
    )
  }
  return (
    <>
      <div className="big" aria-label={`${fmtLeft(secs)} left`}>
        {fmtLeft(secs)}
      </div>
      <div className="mute">
        about {blocks.toLocaleString('en-US')} blocks · lapses at block {fmtBlock(deadline)}
      </div>
    </>
  )
}

export function Notice({ tone, children }: { tone: 'info' | 'error'; children: ReactNode }) {
  return (
    <div className={tone === 'error' ? 'err' : 'notice'} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  )
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="skeleton" aria-label="Loading" role="status">
      {Array.from({ length: lines }).map((_, i) => (
        <span key={i} className="skeleton-line" style={{ width: `${90 - i * 18}%` }} />
      ))}
    </div>
  )
}

export function Divider({ children }: { children: ReactNode }) {
  return (
    <div className="divider">
      <span>{children}</span>
    </div>
  )
}
