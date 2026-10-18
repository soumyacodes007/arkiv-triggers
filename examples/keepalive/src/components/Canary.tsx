'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import type { Hex } from 'viem'
import {
  APP,
  EXPLORER,
  checkInCanary,
  connectWallet,
  createCanary,
  createSessionKey,
  forgetSessionKey,
  friendly,
  fmtBlock,
  glmBalance,
  ownerFromInjected,
  ownerFromSession,
  readSessionKey,
  readTriggers,
  retireCanary,
  shortKey,
  toRow,
  type CanaryRow,
  type Owner,
  type Period,
} from '@/lib/arkiv'
import { useBlockClock } from '@/lib/useBlockClock'
import { CanaryDetail } from './CanaryDetail'
import { CanaryList } from './CanaryList'
import { NewCanaryForm } from './NewCanaryForm'
import { Notice, StatusMark, type LiveState } from './ui'
import { WalletPanel } from './WalletPanel'

const noopSubscribe = () => () => {}
/** False on the server and during hydration, true after mount: keeps the first client frame equal to the server's. */
function useMounted() {
  return useSyncExternalStore(noopSubscribe, () => true, () => false)
}

const STATE_ORDER: Record<CanaryRow['state'], number> = { ALIVE: 0, LAPSED: 1, FAILED: 2, DEAD: 3 }

function sortRows(rows: CanaryRow[]): CanaryRow[] {
  return [...rows].sort((a, b) => {
    const s = STATE_ORDER[a.state] - STATE_ORDER[b.state]
    if (s !== 0) return s
    if (a.state === 'ALIVE' && a.deadline && b.deadline) return Number(BigInt(a.deadline) - BigInt(b.deadline))
    return a.key.localeCompare(b.key)
  })
}

export default function Canary() {
  const { block, blockSeconds, clock, failed: clockFailed } = useBlockClock()

  const mounted = useMounted()
  // A session wallet found in this browser is restored when the state is created (the storage read returns
  // nothing on the server). Wallet-dependent UI waits for `mounted`, so the first frame matches the server's.
  const [owner, setOwner] = useState<Owner | undefined>(() => {
    const pk = readSessionKey()
    return pk ? ownerFromSession(pk) : undefined
  })
  const shown = mounted ? owner : undefined
  const [rows, setRows] = useState<{ owner: string; items: CanaryRow[] }>()
  const [balance, setBalance] = useState<{ owner: string; value?: string; error?: string }>()
  const [live, setLive] = useState<LiveState>('off')
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [checkPeriodId, setCheckPeriodId] = useState('3m')

  // Balance of the signing address (refreshed after every action).
  useEffect(() => {
    if (!owner) return
    let cancelled = false
    const addr = owner.address
    glmBalance(addr).then(
      (value) => !cancelled && setBalance({ owner: addr, value }),
      (e) => !cancelled && setBalance({ owner: addr, error: friendly(e) }),
    )
    return () => {
      cancelled = true
    }
  }, [owner, reload])

  // The owner's canaries: one snapshot, then live updates from the WebSocket, plus a 30 s safety refresh.
  useEffect(() => {
    if (!owner) return
    let cancelled = false
    const addr = owner.address
    const t = readTriggers()
    const refresh = () =>
      t
        .listRules({ creator: addr, app: APP })
        .then((list) => {
          if (!cancelled) setRows({ owner: addr, items: list.map(toRow) })
        })
        .catch((e) => {
          if (!cancelled) setError(friendly(e))
        })
    void refresh()
    const stop = t.watch({
      creator: addr,
      onReceipt: () => void refresh(),
      onRule: () => void refresh(),
      onStatus: setLive,
      onError: () => setLive('reconnecting'),
      minIntervalMs: 8000,
    })
    const poll = setInterval(() => void refresh(), 30_000)
    return () => {
      cancelled = true
      clearInterval(poll)
      stop()
    }
  }, [owner, reload])

  const items = shown && rows?.owner === shown.address ? sortRows(rows.items) : undefined
  const balanceNow = shown && balance?.owner === shown.address ? balance : undefined
  const selectedRow = items?.find((r) => r.key === selected) ?? items?.find((r) => r.state === 'ALIVE') ?? items?.[0]
  const noGas = balanceNow?.value === '0'

  async function connectMetaMask() {
    setBusy('CONNECTING')
    setError(undefined)
    setNotice(undefined)
    try {
      const c = await connectWallet()
      setOwner(ownerFromInjected(c.eth, c.address))
    } catch (e) {
      setError(friendly(e))
    } finally {
      setBusy(undefined)
    }
  }

  function useSession() {
    setError(undefined)
    setNotice(undefined)
    try {
      setOwner(ownerFromSession(readSessionKey() ?? createSessionKey()))
    } catch (e) {
      setError(friendly(e))
    }
  }

  function disconnect() {
    setOwner(undefined)
    setSelected(undefined)
    setNotice('Disconnected from this page. MetaMask still holds the account; nothing was changed on Arkiv.')
  }

  function forget() {
    forgetSessionKey()
    setOwner(undefined)
    setSelected(undefined)
    setNotice('Session key removed from this browser. Its address and any GLM in it still exist on Arkiv.')
  }

  async function run(label: string, job: () => Promise<string>) {
    setBusy(label)
    setError(undefined)
    setNotice(undefined)
    try {
      setNotice(await job())
    } catch (e) {
      setError(friendly(e))
    } finally {
      setBusy(undefined)
      setReload((n) => n + 1)
    }
  }

  function create(input: { statement: string; period: Period; action: 'receipt' | 'webhook'; url?: string }) {
    if (!owner) return
    void run('CREATING CANARY', async () => {
      const r = await createCanary(owner, input)
      setSelected(r.rule)
      const warn = r.warnings.length ? ` ${r.warnings.join(' ')}` : ''
      return `Canary created. It lapses in ${input.period.label.toLowerCase()} unless you check in. Rule ${shortKey(r.rule)}.${warn}`
    })
  }

  function checkIn(row: CanaryRow, period: Period) {
    if (!owner) return
    void run('CHECKING IN', async () => {
      const r = await checkInCanary(owner, { target: row.target as Hex, rule: row.key as Hex, period })
      return `Checked in for ${period.label.toLowerCase()}. The canary's expiry was reset${
        r.ruleExtended ? ', and its rule was extended to match' : ''
      }. Transaction ${shortKey(r.txHash)}.`
    })
  }

  function retire(row: CanaryRow) {
    if (!owner) return
    void run('RETIRING', async () => {
      const tx = await retireCanary(owner, {
        rule: row.key as Hex,
        target: row.state === 'ALIVE' ? (row.target as Hex) : undefined,
      })
      setSelected(undefined)
      return `Retired publicly. The rule can no longer fire. Transaction ${shortKey(tx)}.`
    })
  }

  const feedText = !shown ? 'NOT WATCHING' : undefined

  return (
    <>
      <section className="status-bar box" aria-label="Network status">
        <div>
          <div className="label">Block</div>
          <div className="mono-num big-num" aria-live="off">
            {block !== undefined ? fmtBlock(block) : clockFailed ? 'unreachable' : '...'}
          </div>
        </div>
        <div className="right">
          <div className="label">Live</div>
          {feedText ? <span className="mono-num">{feedText}</span> : <StatusMark status={live} />}
          {clock && <div className="mute small">Arkiv Tiramisu</div>}
        </div>
      </section>

      {clockFailed && (
        <div className="top-gap">
          <Notice tone="info">The block clock cannot be reached right now. Times below may be stale; retrying.</Notice>
        </div>
      )}

      <WalletPanel
        owner={shown}
        balance={balanceNow?.value}
        balanceError={balanceNow?.error}
        busy={!!busy}
        onMetaMask={connectMetaMask}
        onSession={useSession}
        onDisconnect={disconnect}
        onForget={forget}
      />

      <NewCanaryForm signedIn={!!shown} noGas={noGas} busy={!!busy} onCreate={create} />

      {shown && selectedRow && (
        <CanaryDetail
          row={selectedRow}
          owner={shown}
          block={block}
          blockSeconds={blockSeconds}
          live={live}
          busy={busy}
          checkPeriodId={checkPeriodId}
          onCheckPeriod={setCheckPeriodId}
          onCheckIn={checkIn}
          onRetire={retire}
        />
      )}

      <CanaryList rows={items} selectedKey={selectedRow?.key} onSelect={setSelected} hasWallet={!!shown} />

      {(error || notice || busy) && (
        <section className="top-gap" aria-live="polite">
          {busy && <div className="label" role="status">{busy.toLowerCase()}...</div>}
          {error && <Notice tone="error">{error}</Notice>}
          {notice && <Notice tone="info">{notice}</Notice>}
        </section>
      )}

      <p className="mute small top-gap">
        Transactions are public on the{' '}
        <a href={EXPLORER} target="_blank" rel="noreferrer noopener">
          Tiramisu explorer
        </a>
        .
      </p>
    </>
  )
}
