'use client'

import { useState } from 'react'
import Link from 'next/link'
import {
  EXPLORER,
  fmtBlock,
  fmtBlockDate,
  friendly,
  isHexKey,
  readTriggers,
  shortKey,
  trailToRow,
  type BlockClock,
  type CanaryRow,
} from '@/lib/arkiv'
import { CopyButton, Divider, Notice, Skeleton, TimeLeft } from './ui'
import { useBlockClock } from '@/lib/useBlockClock'

type Result = { kind: 'idle' } | { kind: 'loading' } | { kind: 'missing' } | { kind: 'error'; message: string } | { kind: 'ok'; row: CanaryRow; clock: BlockClock }

/** Anyone can check any canary by its rule key: no wallet, no account. */
export function PublicCheck() {
  const [input, setInput] = useState('')
  const [result, setResult] = useState<Result>({ kind: 'idle' })
  const [checked, setChecked] = useState<string>()
  const clock = useBlockClock()
  const key = input.trim()
  const valid = isHexKey(key)
  const formError = key && !valid ? 'A rule key is 0x followed by 64 hex characters.' : undefined

  async function check() {
    if (!valid) return
    setResult({ kind: 'loading' })
    setChecked(key)
    try {
      const t = readTriggers()
      const [trail, c] = await Promise.all([t.getRule(key as `0x${string}`), t.clock()])
      setResult(trail ? { kind: 'ok', row: trailToRow(key, trail), clock: c } : { kind: 'missing' })
    } catch (e) {
      setResult({ kind: 'error', message: friendly(e) })
    }
  }

  return (
    <section className="box" aria-labelledby="check-h">
      <Divider>
        <span id="check-h">04 · CHECK ANY CANARY</span>
      </Divider>
      <p className="mute">
        Paste a rule key to see whether a canary is alive, lapsed or fired. No wallet needed. The answer comes from
        Arkiv itself, not from any one server.
      </p>
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault()
          void check()
        }}
        role="search"
      >
        <label htmlFor="rule-key" className="sr-only">
          Rule key
        </label>
        <input
          id="rule-key"
          className="input grow"
          placeholder="0x… rule key"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={!!formError}
          aria-describedby={formError ? 'rule-key-error' : undefined}
        />
        <button type="submit" className="btn primary" disabled={!valid || result.kind === 'loading'}>
          {result.kind === 'loading' ? 'Checking...' : 'Check'}
        </button>
      </form>
      {formError && (
        <p id="rule-key-error" className="err top-gap">
          {formError}
        </p>
      )}

      <div className="top-gap" aria-live="polite">
        {result.kind === 'loading' && <Skeleton lines={4} />}
        {result.kind === 'missing' && (
          <Notice tone="info">
            No rule with key {shortKey(checked ?? '')} on Arkiv Tiramisu. Check the key, or the canary may have been
            retired.
          </Notice>
        )}
        {result.kind === 'error' && <Notice tone="error">{result.message}</Notice>}
        {result.kind === 'ok' && <Outcome row={result.row} clock={result.clock} now={clock.block} blockSeconds={clock.blockSeconds} />}
      </div>
    </section>
  )
}

function Outcome({ row, clock, now, blockSeconds }: { row: CanaryRow; clock: BlockClock; now?: bigint; blockSeconds: number }) {
  return (
    <div>
      <div className="row-wrap">
        <span className="state">{row.state}</span>
        <span className="grow statement">{row.statement || 'Untitled canary'}</span>
      </div>
      {row.state === 'ALIVE' && row.deadline && (
        <div className="top-gap">
          <div className="label">Time left</div>
          <TimeLeft deadline={row.deadline} now={now} blockSeconds={blockSeconds} />
        </div>
      )}
      <div className="kv top-gap">
        <span className="label">Rule</span>
        <span className="mono-num break">{row.key}</span>
        {row.target && (
          <>
            <span className="label">Canary</span>
            <span className="mono-num break">{row.target}</span>
          </>
        )}
        <span className="label">Owner</span>
        <span className="mono-num break">{row.creator}</span>
        {row.deadline && row.state !== 'ALIVE' && (
          <>
            <span className="label">Lapsed at block</span>
            <span className="mono-num">{fmtBlock(row.deadline)}</span>
          </>
        )}
        {row.firedAt && (
          <>
            <span className="label">Fired at block</span>
            <span className="mono-num">
              {fmtBlock(row.firedAt)}
              <span className="mute small"> · {fmtBlockDate(row.firedAt, clock)}</span>
            </span>
          </>
        )}
        {row.worker && (
          <>
            <span className="label">Worker</span>
            <a href={`${EXPLORER}/address/${row.worker}`} target="_blank" rel="noreferrer noopener" className="mono-num break">
              {row.worker} ↗
            </a>
          </>
        )}
        {row.reason && row.state === 'FAILED' && (
          <>
            <span className="label">Reason</span>
            <span className="break">{row.reason}</span>
          </>
        )}
      </div>
      {row.state === 'LAPSED' && (
        <p className="mute small top-gap">
          The canary has expired on Arkiv. The rule has not produced a receipt yet; a worker should fire it within a few
          blocks.
        </p>
      )}
      <div className="row-wrap top-gap">
        <Link href={`/c/${row.key}`} className="btn">
          Open public page
        </Link>
        <CopyButton label="Copy share link" getText={() => `${window.location.origin}/c/${row.key}`} />
      </div>
    </div>
  )
}
