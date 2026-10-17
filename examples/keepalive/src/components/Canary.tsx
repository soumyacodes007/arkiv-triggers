'use client'

import { useEffect, useState } from 'react'
import type { BlockClock } from 'arkiv-triggers'
import type { Hex } from 'viem'
import {
  APP,
  BLOCK_SECONDS,
  EXPLORER,
  PERIODS,
  checkInCanary,
  connectWallet,
  createCanary,
  fmtBlock,
  fmtBlockDate,
  fmtLeft,
  messageOf,
  periodById,
  readTriggers,
  shortKey,
  toRow,
  type CanaryRow,
  type Eth,
} from '@/lib/arkiv'

const STATE_NOTE: Record<CanaryRow['state'], string> = {
  ALIVE: 'checked in, rule armed',
  LAPSED: 'canary gone, worker has not fired yet',
  DEAD: 'lapsed, rule fired publicly',
  FAILED: 'lapsed, every fire attempt failed',
}

export default function Canary() {
  const [eth, setEth] = useState<Eth>()
  const [address, setAddress] = useState<Hex>()
  const [clock, setClock] = useState<BlockClock>()
  const [ticks, setTicks] = useState(0)
  const [rows, setRows] = useState<CanaryRow[]>([])
  const [live, setLive] = useState<'live' | 'reconnecting' | 'off'>('off')
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()

  const [statement, setStatement] = useState('')
  const [periodId, setPeriodId] = useState('3m')
  const [action, setAction] = useState<'receipt' | 'webhook'>('receipt')
  const [url, setUrl] = useState('')
  const [checkPeriodId, setCheckPeriodId] = useState('3m')

  // Block clock: sync from the chain, then +1 every 2 s locally; re-sync every 30 s.
  useEffect(() => {
    let alive = true
    const sync = async () => {
      try {
        const c = await readTriggers().clock()
        if (alive) {
          setClock(c)
          setTicks(0)
        }
      } catch {
        /* keep the last estimate */
      }
    }
    void sync()
    const tick = setInterval(() => setTicks((n) => n + 1), BLOCK_SECONDS * 1000)
    const resync = setInterval(sync, 30_000)
    return () => {
      alive = false
      clearInterval(tick)
      clearInterval(resync)
    }
  }, [])

  // Owner's canaries: one snapshot, then live refreshes from the WebSocket.
  useEffect(() => {
    if (!address) return
    let cancelled = false
    const t = readTriggers()
    const refresh = () =>
      t
        .listRules({ creator: address, app: APP })
        .then((list) => {
          if (!cancelled) setRows(list.map(toRow))
        })
        .catch((e) => {
          if (!cancelled) setError(messageOf(e))
        })
    void refresh()
    const stop = t.watch({
      creator: address,
      onReceipt: () => void refresh(),
      onRule: () => void refresh(),
      onStatus: (s) => setLive(s),
      onError: () => setLive('reconnecting'),
      minIntervalMs: 8000,
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [address, reload])

  const est = clock ? clock.block + BigInt(ticks) : undefined
  const blockSeconds = clock?.blockSeconds ?? BLOCK_SECONDS
  const alive = rows.filter((r) => r.state === 'ALIVE').sort((a, b) => Number(BigInt(a.deadline!) - BigInt(b.deadline!)))
  const hero = rows.find((r) => r.key === selected) ?? alive[0] ?? rows[0]

  async function connect() {
    setError(undefined)
    try {
      const c = await connectWallet()
      setEth(c.eth)
      setAddress(c.address)
    } catch (e) {
      setError(messageOf(e))
    }
  }

  async function run(label: string, job: () => Promise<string>) {
    setBusy(label)
    setError(undefined)
    setNotice(undefined)
    try {
      setNotice(await job())
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(undefined)
      setReload((n) => n + 1)
    }
  }

  function create() {
    if (!eth || !address) return
    const s = statement.trim()
    if (!s) return setError('Write the public statement first.')
    if (action === 'webhook' && !url.trim()) return setError('A webhook needs an https URL, or choose RECEIPT.')
    run('CREATING CANARY', async () => {
      const r = await createCanary(eth, address, {
        statement: s,
        period: periodById(periodId),
        action,
        url: url.trim() || undefined,
      })
      setSelected(r.rule)
      setStatement('')
      return `canary ${r.target} armed by rule ${r.rule}${r.warnings.length ? ` · ${r.warnings.join(' ')}` : ''}`
    })
  }

  function checkIn(row: CanaryRow) {
    if (!eth || !address) return
    run('CHECKING IN', async () => {
      const tx = await checkInCanary(eth, address, row.target as Hex, periodById(checkPeriodId))
      return `checked in for ${periodById(checkPeriodId).label}; expiry reset from now · tx ${tx}`
    })
  }

  const heroRemaining =
    hero?.state === 'ALIVE' && est !== undefined ? Number(BigInt(hero.deadline!) - est) : undefined

  return (
    <>
      <section className="box">
        <div className="row-between">
          <div>
            <div className="label">Block</div>
            <div className="mono-num">{est !== undefined ? fmtBlock(est) : '---'}</div>
          </div>
          <div className="right">
            <div className="label">Feed</div>
            <div>{address ? live.toUpperCase() : 'NOT CONNECTED'}</div>
          </div>
        </div>
        <div className="divider">
          <span>00 · WALLET</span>
        </div>
        {address ? (
          <div className="mono-num break">{address}</div>
        ) : (
          <button className="btn primary" onClick={connect} disabled={!!busy}>
            Connect wallet
          </button>
        )}
      </section>

      {address && (
        <section className="box">
          <div className="divider">
            <span>01 · NEW CANARY</span>
          </div>
          <p className="mute">
            A canary is a public statement plus a deadline. Check in before the deadline and it stays alive. If
            you stop checking in, the rule fires and writes a public receipt that anyone can verify. Everything
            here is public: do not write anything you need to keep secret.
          </p>
          <label className="label" htmlFor="statement">
            Public statement
          </label>
          <textarea
            id="statement"
            className="input"
            rows={3}
            maxLength={400}
            placeholder="As of today we have received no secret orders."
            value={statement}
            onChange={(e) => setStatement(e.target.value)}
          />
          <div className="label top-gap">Check-in period (lapses if not renewed)</div>
          <Seg options={PERIODS.map((p) => ({ id: p.id, label: p.label }))} value={periodId} onChange={setPeriodId} />
          <div className="label top-gap">When it lapses</div>
          <Seg
            options={[
              { id: 'receipt', label: 'RECEIPT (PUBLIC)' },
              { id: 'webhook', label: 'WEBHOOK' },
            ]}
            value={action}
            onChange={(v) => setAction(v as 'receipt' | 'webhook')}
          />
          {action === 'webhook' && (
            <input
              className="input top-gap"
              placeholder="https://your-status-page.example/hook"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              aria-label="Webhook URL"
            />
          )}
          <p className="mute small">
            The receipt is the public signal: a signed entity on Arkiv that any worker writes when the canary
            lapses. A webhook is an extra alert to a URL of your choice; it must be https and public.
          </p>
          <button className="btn primary top-gap" onClick={create} disabled={!!busy}>
            {busy === 'CREATING CANARY' ? 'Creating...' : 'Create canary'}
          </button>
        </section>
      )}

      {address && hero && (
        <section className="box">
          <div className="divider">
            <span>02 · TIME LEFT</span>
          </div>
          <div className="label">{hero.statement || 'Untitled canary'}</div>
          {hero.state === 'ALIVE' && heroRemaining !== undefined ? (
            <>
              <div className="big">{fmtLeft(heroRemaining * blockSeconds)}</div>
              <div className="mute">
                {Math.max(heroRemaining, 0)} blocks until it lapses at block {fmtBlock(hero.deadline!)}
              </div>
              <div className="top-gap">
                <div className="label">Check in for</div>
                <Seg
                  options={PERIODS.map((p) => ({ id: p.id, label: p.label }))}
                  value={checkPeriodId}
                  onChange={setCheckPeriodId}
                />
                <button className="btn primary top-gap" onClick={() => checkIn(hero)} disabled={!!busy}>
                  {busy === 'CHECKING IN' ? 'Checking in...' : 'Check in'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="big">{hero.state}</div>
              <div className="mute">{STATE_NOTE[hero.state]}</div>
            </>
          )}
          <div className="mute small top-gap">Canary {shortKey(hero.target)}</div>
        </section>
      )}

      {address && (
        <section className="box">
          <div className="divider">
            <span>03 · CANARIES</span>
          </div>
          {rows.length === 0 && <p className="mute">No canaries yet. Create one above.</p>}
          {rows.map((r) => (
            <button
              key={r.key}
              className={`list-row ${hero?.key === r.key ? 'sel' : ''}`}
              onClick={() => setSelected(r.key)}
              aria-pressed={hero?.key === r.key}
            >
              <span className="state">{r.state}</span>
              <span className="grow">
                <span className="block-line">{r.statement || 'Untitled canary'}</span>
                <span className="mute small">
                  rule {shortKey(r.key)} · canary {shortKey(r.target)}
                </span>
              </span>
              <span className="right small">
                {r.deadline && <span className="block-line">lapses {fmtBlock(r.deadline)}</span>}
                {r.state === 'DEAD' && r.firedAt && (
                  <>
                    <span className="block-line">fired {fmtBlock(r.firedAt)}</span>
                    {clock && <span className="block-line">{fmtBlockDate(r.firedAt, clock)}</span>}
                    {r.worker && (
                      <a
                        href={`${EXPLORER}/address/${r.worker}`}
                        target="_blank"
                        rel="noreferrer noopener"
                        onClick={(e) => e.stopPropagation()}
                      >
                        worker {shortKey(r.worker)} ↗
                      </a>
                    )}
                  </>
                )}
              </span>
            </button>
          ))}
        </section>
      )}

      {(error || notice || busy) && (
        <section className="box" aria-live="polite">
          {busy && <div className="label">{busy}...</div>}
          {error && <div className="err">{error}</div>}
          {notice && <div className="break small">{notice}</div>}
        </section>
      )}
    </>
  )
}

function Seg({
  options,
  value,
  onChange,
}: {
  options: { id: string; label: string }[]
  value: string
  onChange: (id: string) => void
}) {
  return (
    <div className="seg" role="group">
      {options.map((o) => (
        <button
          key={o.id}
          className={`btn ${value === o.id ? 'primary' : ''}`}
          onClick={() => onChange(o.id)}
          aria-pressed={value === o.id}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}
