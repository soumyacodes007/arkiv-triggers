'use client'

import { useState } from 'react'
import Link from 'next/link'
import { EXPLORER, PERIODS, fmtBlock, secondsUntil, shortKey, type CanaryRow, type Owner, type Period } from '@/lib/arkiv'
import { CopyButton, Divider, Seg, StatusMark, TimeLeft, type LiveState } from './ui'

const STATE_NOTE: Record<CanaryRow['state'], string> = {
  ALIVE: 'Checked in. The rule is armed and will fire if the deadline passes.',
  LAPSED: 'The canary has expired. No worker has fired its rule yet; that usually takes a few blocks.',
  DEAD: 'Lapsed. The rule fired and wrote a public receipt.',
  FAILED: 'Lapsed. Every attempt to fire the rule failed. The receipt says why.',
}

export function CanaryDetail({
  row,
  owner,
  block,
  blockSeconds,
  live,
  busy,
  checkPeriodId,
  onCheckPeriod,
  onCheckIn,
  onRetire,
}: {
  row: CanaryRow
  owner?: Owner
  block?: bigint
  blockSeconds: number
  live: LiveState
  busy: string | undefined
  checkPeriodId: string
  onCheckPeriod: (id: string) => void
  onCheckIn: (row: CanaryRow, period: Period) => void
  onRetire: (row: CanaryRow) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const isOwner = owner?.address.toLowerCase() === row.creator.toLowerCase()
  const remaining =
    row.state === 'ALIVE' && row.deadline && block !== undefined ? secondsUntil(row.deadline, block, blockSeconds) : undefined
  const sharePath = `/c/${row.key}`

  // A check-in sets the expiry to the chosen period from now, so a period shorter than the time left would
  // move the expiry earlier. The engine refuses that, so those options are disabled with the reason.
  const periodOptions = PERIODS.map((p) => {
    const shorter = remaining !== undefined && p.seconds <= remaining
    return {
      id: p.id,
      label: p.label,
      disabled: shorter,
      reason: shorter ? 'shorter than the time left' : undefined,
    }
  })
  const chosen = PERIODS.find((p) => p.id === checkPeriodId) ?? PERIODS[0]
  const checkInBlocked = !owner
    ? 'connect the wallet that created this canary'
    : !isOwner
      ? 'this canary belongs to another wallet'
      : busy
        ? 'another action is running'
        : periodOptions.find((o) => o.id === checkPeriodId)?.disabled
          ? 'pick a period longer than the time left'
          : undefined

  const retireBlocked = !owner
    ? 'connect the wallet that created this canary'
    : !isOwner
      ? 'this canary belongs to another wallet'
      : busy
        ? 'another action is running'
        : row.state !== 'ALIVE' && row.state !== 'LAPSED'
          ? 'nothing to retire: it has already fired'
          : undefined

  return (
    <section className="box" aria-labelledby="detail-h">
      <Divider>
        <span id="detail-h">02 · CANARY {shortKey(row.key)}</span>
      </Divider>
      <div className="row-wrap">
        <span className="state">{row.state}</span>
        <span className="grow label">{isOwner ? 'Yours' : 'Public view'}</span>
        <StatusMark status={live} />
      </div>
      <div className="statement top-gap">{row.statement || 'Untitled canary'}</div>
      <p className="mute">{STATE_NOTE[row.state]}</p>

      {row.state === 'ALIVE' && row.deadline && (
        <div className="top-gap">
          <div className="label">Time left</div>
          <TimeLeft deadline={row.deadline} now={block} blockSeconds={blockSeconds} />
        </div>
      )}

      {row.state === 'DEAD' && row.firedAt && (
        <div className="kv top-gap">
          <span className="label">Fired at block</span>
          <span className="mono-num">{fmtBlock(row.firedAt)}</span>
          {row.worker && (
            <>
              <span className="label">Worker</span>
              <a href={`${EXPLORER}/address/${row.worker}`} target="_blank" rel="noreferrer noopener" className="mono-num break">
                {row.worker} ↗
              </a>
            </>
          )}
        </div>
      )}

      {row.state === 'FAILED' && row.reason && <div className="notice top-gap">Reason: {row.reason}</div>}

      {row.state === 'ALIVE' && (
        <div className="top-gap">
          <div className="label">Check in for</div>
          <Seg
            label="Check-in period"
            options={periodOptions}
            value={checkPeriodId}
            onChange={onCheckPeriod}
            disabled={!isOwner || !owner || !!busy}
          />
          <div className="top-gap">
            <button
              type="button"
              className="btn primary"
              onClick={() => onCheckIn(row, chosen)}
              disabled={!!checkInBlocked}
              aria-describedby={checkInBlocked ? 'checkin-why' : undefined}
            >
              {busy === 'CHECKING IN' ? 'Checking in...' : 'Check in'}
            </button>
            {checkInBlocked && (
              <p id="checkin-why" className="mute small top-gap">
                Disabled: {checkInBlocked}.
              </p>
            )}
            <p className="mute small top-gap">
              Check-in resets the canary to the period from now. In the same transaction the rule is extended to that
              expiry plus 7 days, so the rule outlives the canary.
            </p>
          </div>
        </div>
      )}

      <div className="top-gap">
        <div className="label">Share</div>
        <div className="row-wrap">
          <span className="mono-num break grow small">{sharePath}</span>
          <CopyButton label="Copy share link" getText={() => `${window.location.origin}${sharePath}`} />
          <Link href={sharePath} className="btn">
            Open
          </Link>
        </div>
        <p className="mute small top-gap">
          Anyone with this link can see the canary&apos;s state, with no wallet needed.
        </p>
      </div>

      {(row.state === 'ALIVE' || row.state === 'LAPSED') && (
        <div className="top-gap">
          {!confirming ? (
            <>
              <button type="button" className="btn" onClick={() => setConfirming(true)} disabled={!!retireBlocked}>
                Retire canary
              </button>
              {retireBlocked && <p className="mute small top-gap">Retire is disabled: {retireBlocked}.</p>}
            </>
          ) : (
            <div className="confirm" role="alertdialog" aria-labelledby="retire-h">
              <div id="retire-h" className="label">Retire this canary?</div>
              <p className="top-gap">
                Retiring deletes the rule, so it can never fire, and deletes the canary. The deletions are public
                transactions: anyone can see that this canary was retired, and when. Retiring cannot be hidden.
              </p>
              <div className="row-wrap">
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    setConfirming(false)
                    onRetire(row)
                  }}
                >
                  Yes, retire it publicly
                </button>
                <button type="button" className="btn" onClick={() => setConfirming(false)} autoFocus>
                  Keep it
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
