'use client'

import Link from 'next/link'
import { fmtBlock, shortKey, type CanaryRow } from '@/lib/arkiv'
import { Divider, Skeleton } from './ui'

const TAG: Record<CanaryRow['state'], string> = {
  ALIVE: 'ALIVE',
  LAPSED: 'LAPSED',
  DEAD: 'DEAD',
  FAILED: 'FAILED',
}

export function CanaryList({
  rows,
  selectedKey,
  onSelect,
  hasWallet,
}: {
  rows?: CanaryRow[]
  selectedKey?: string
  onSelect: (key: string) => void
  hasWallet: boolean
}) {
  return (
    <section className="box" aria-labelledby="list-h">
      <Divider>
        <span id="list-h">03 · YOUR CANARIES</span>
      </Divider>
      {!hasWallet ? (
        <p className="mute">Connect a wallet to see the canaries it created.</p>
      ) : rows === undefined ? (
        <Skeleton lines={3} />
      ) : rows.length === 0 ? (
        <div className="empty">
          <p>No canaries yet.</p>
          <p className="mute small">Write a statement above and create one. It takes one transaction.</p>
        </div>
      ) : (
        <ul className="plain-list" aria-label="Your canaries">
          {rows.map((r) => {
            const selected = r.key === selectedKey
            return (
              <li key={r.key}>
                <button
                  type="button"
                  className={`list-row ${selected ? 'sel' : ''}`}
                  onClick={() => onSelect(r.key)}
                  aria-pressed={selected}
                  aria-label={`${TAG[r.state]}: ${r.statement || 'untitled canary'}, rule ${shortKey(r.key)}`}
                >
                  <span className="state">{TAG[r.state]}</span>
                  <span className="grow">
                    <span className="block-line">{r.statement || 'Untitled canary'}</span>
                    <span className="mute small">rule {shortKey(r.key)}</span>
                  </span>
                  <span className="right small">
                    {r.state === 'ALIVE' && r.deadline && <span className="block-line">lapses at {fmtBlock(r.deadline)}</span>}
                    {r.state === 'DEAD' && r.firedAt && <span className="block-line">fired at {fmtBlock(r.firedAt)}</span>}
                  </span>
                </button>
                <div className="list-foot small">
                  <Link href={`/c/${r.key}`} className="mute">
                    public page
                  </Link>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
