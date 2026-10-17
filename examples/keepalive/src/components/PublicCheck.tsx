'use client'

import { useState } from 'react'
import type { BlockClock } from 'arkiv-triggers'
import {
  EXPLORER,
  fmtBlock,
  fmtBlockDate,
  isHexKey,
  messageOf,
  readTriggers,
  shortKey,
  trailToRow,
  type CanaryRow,
} from '@/lib/arkiv'

/** Anyone can check any canary by its rule key: no wallet, no account. */
export default function PublicCheck() {
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [row, setRow] = useState<CanaryRow>()
  const [clock, setClock] = useState<BlockClock>()
  const [notFound, setNotFound] = useState(false)

  async function check() {
    const key = input.trim()
    setError(undefined)
    setNotFound(false)
    setRow(undefined)
    if (!isHexKey(key)) return setError('A rule key is 0x followed by 64 hex characters.')
    setBusy(true)
    try {
      const t = readTriggers()
      const [trail, c] = await Promise.all([t.getRule(key as `0x${string}`), t.clock()])
      setClock(c)
      if (!trail) return setNotFound(true)
      setRow(trailToRow(key, trail))
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="box">
      <div className="divider">
        <span>04 · CHECK ANY CANARY</span>
      </div>
      <p className="mute">
        Paste a rule key to see whether a canary has lapsed. You do not need a wallet, and the answer comes from
        Arkiv, not from any one server.
      </p>
      <div className="inline-form">
        <input
          className="input grow"
          placeholder="0x... rule key"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && check()}
          aria-label="Rule key"
          spellCheck={false}
        />
        <button className="btn primary" onClick={check} disabled={busy}>
          {busy ? 'Checking...' : 'Check'}
        </button>
      </div>

      {error && <div className="err top-gap">{error}</div>}
      {notFound && <div className="top-gap">No rule with that key on Arkiv Tiramisu.</div>}

      {row && (
        <div className="top-gap">
          <div className="big-state">{row.state}</div>
          <div className="label top-gap">Statement</div>
          <div className="break">{row.statement || 'Untitled canary'}</div>
          <div className="kv top-gap">
            <span className="label">Rule</span>
            <span className="mono-num break">{row.key}</span>
            <span className="label">Canary</span>
            <span className="mono-num break">{row.target || '-'}</span>
            <span className="label">Owner</span>
            <span className="mono-num break">{row.creator}</span>
            {row.deadline && (
              <>
                <span className="label">{row.state === 'ALIVE' ? 'Lapses at block' : 'Lapsed at block'}</span>
                <span className="mono-num">
                  {fmtBlock(row.deadline)}
                  {clock && <span className="mute"> · {fmtBlockDate(row.deadline, clock)}</span>}
                </span>
              </>
            )}
            {row.firedAt && (
              <>
                <span className="label">Fired at block</span>
                <span className="mono-num">{fmtBlock(row.firedAt)}</span>
                <span className="label">Worker</span>
                <span className="mono-num">
                  {row.worker && (
                    <a href={`${EXPLORER}/address/${row.worker}`} target="_blank" rel="noreferrer noopener">
                      {shortKey(row.worker)} ↗
                    </a>
                  )}
                </span>
              </>
            )}
          </div>
          {row.state === 'LAPSED' && (
            <p className="mute small top-gap">
              The canary has expired on Arkiv. The rule has not produced a receipt yet; a worker should fire it
              within a few blocks.
            </p>
          )}
        </div>
      )}
    </section>
  )
}
