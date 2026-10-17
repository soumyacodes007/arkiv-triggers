'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import {
  EXPLORER,
  fmtBlock,
  fmtBlockDate,
  friendly,
  isHexKey,
  readTriggers,
  trailToRow,
  type CanaryRow,
} from '@/lib/arkiv'
import { useBlockClock } from '@/lib/useBlockClock'
import { CopyButton, Divider, Notice, Skeleton, StatusMark, TimeLeft, type LiveState } from './ui'

const NOTE: Record<CanaryRow['state'], string> = {
  ALIVE: 'Checked in. If the owner stops checking in, the rule fires and a public receipt is written.',
  LAPSED: 'Expired on Arkiv. The rule has not written a receipt yet; a worker usually fires it within a few blocks.',
  DEAD: 'Lapsed. The rule fired, and the receipt below is the public proof.',
  FAILED: 'Lapsed. Every attempt to fire the rule failed.',
}

type View =
  | { key: string; kind: 'ok'; row: CanaryRow }
  | { key: string; kind: 'missing' }
  | { key: string; kind: 'error'; message: string }

/** Public page for one canary: reads its rule straight from Arkiv. No wallet, no account. */
export function CanaryView({ ruleKey }: { ruleKey: string }) {
  const clock = useBlockClock()
  const [view, setView] = useState<View>()
  const [live, setLive] = useState<LiveState>('off')
  const valid = isHexKey(ruleKey)

  useEffect(() => {
    if (!valid) return
    let cancelled = false
    const t = readTriggers()
    const load = () =>
      t.getRule(ruleKey as `0x${string}`).then(
        (trail) => {
          if (cancelled) return
          setView(trail ? { key: ruleKey, kind: 'ok', row: trailToRow(ruleKey, trail) } : { key: ruleKey, kind: 'missing' })
        },
        (e) => !cancelled && setView({ key: ruleKey, kind: 'error', message: friendly(e) }),
      )
    void load()
    const stop = t.watch({
      rule: ruleKey as `0x${string}`,
      onReceipt: () => void load(),
      onStatus: setLive,
      onError: () => setLive('reconnecting'),
      minIntervalMs: 8000,
    })
    // A check-in changes the deadline without a receipt, so re-read every 30 s as well.
    const poll = setInterval(() => void load(), 30_000)
    return () => {
      cancelled = true
      clearInterval(poll)
      stop()
    }
  }, [ruleKey, valid])

  if (!valid) {
    return (
      <section className="box">
        <Notice tone="error">That is not a rule key. A rule key is 0x followed by 64 hex characters.</Notice>
        <p className="top-gap">
          <Link href="/">Back to Canary</Link>
        </p>
      </section>
    )
  }

  const current = view?.key === ruleKey ? view : undefined

  return (
    <>
      <section className="status-bar box" aria-label="Canary status">
        <div>
          <div className="label">Public canary</div>
          <div className="mono-num small break">{ruleKey}</div>
        </div>
        <div className="right">
          <div className="label">Live</div>
          <StatusMark status={live} />
        </div>
      </section>

      {!current && (
        <section className="box" aria-label="Loading canary">
          <Skeleton lines={5} />
        </section>
      )}

      {current?.kind === 'error' && (
        <section className="box">
          <Notice tone="error">{current.message}</Notice>
        </section>
      )}

      {current?.kind === 'missing' && (
        <section className="box">
          <Divider>
            <span>NOT FOUND</span>
          </Divider>
          <p>No canary with this rule key on Arkiv Tiramisu.</p>
          <p className="mute">It may have been retired by its owner, or the key may be mistyped.</p>
        </section>
      )}

      {current?.kind === 'ok' && (
        <section className="box" aria-labelledby="canary-h">
          <Divider>
            <span id="canary-h">CANARY</span>
          </Divider>
          <div className="big-state" aria-label={`State: ${current.row.state}`}>
            {current.row.state}
          </div>
          <div className="statement top-gap">{current.row.statement || 'Untitled canary'}</div>
          <p className="mute">{NOTE[current.row.state]}</p>

          {current.row.state === 'ALIVE' && current.row.deadline && (
            <div className="top-gap">
              <div className="label">Time left before it lapses</div>
              <TimeLeft deadline={current.row.deadline} now={clock.block} blockSeconds={clock.blockSeconds} />
            </div>
          )}

          {current.row.firedAt && (
            <div className="kv top-gap">
              <span className="label">Fired at block</span>
              <span className="mono-num">
                {fmtBlock(current.row.firedAt)}
                {clock.clock && <span className="mute small"> · {fmtBlockDate(current.row.firedAt, clock.clock)}</span>}
              </span>
              {current.row.worker && (
                <>
                  <span className="label">Worker</span>
                  <a
                    href={`${EXPLORER}/address/${current.row.worker}`}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="mono-num break"
                  >
                    {current.row.worker} ↗
                  </a>
                </>
              )}
              {current.row.reason && (
                <>
                  <span className="label">Receipt says</span>
                  <span className="break">{current.row.reason}</span>
                </>
              )}
            </div>
          )}

          <div className="kv top-gap">
            <span className="label">Owner</span>
            <span className="mono-num break">{current.row.creator}</span>
          </div>

          <div className="row-wrap top-gap">
            <CopyButton label="Copy share link" getText={() => window.location.href} />
            <Link href="/" className="btn">
              Canary home
            </Link>
          </div>
        </section>
      )}

      <p className="mute small top-gap">
        This page reads Arkiv directly. No server decides what it shows.
      </p>
    </>
  )
}
