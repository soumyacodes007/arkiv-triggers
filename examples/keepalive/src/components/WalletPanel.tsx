'use client'

import { useState } from 'react'
import { FAUCET, type Owner } from '@/lib/arkiv'
import { CopyButton, Divider } from './ui'

export function WalletPanel({
  owner,
  balance,
  balanceError,
  busy,
  onMetaMask,
  onSession,
  onDisconnect,
  onForget,
}: {
  owner?: Owner
  balance?: string
  balanceError?: string
  busy: boolean
  onMetaMask: () => void
  onSession: () => void
  onDisconnect: () => void
  onForget: () => void
}) {
  const [confirmForget, setConfirmForget] = useState(false)

  if (!owner) {
    return (
      <section className="box" aria-labelledby="wallet-h">
        <Divider>
          <span id="wallet-h">00 · SIGN IN</span>
        </Divider>
        <p className="mute">
          Creating and renewing canaries are transactions, so they need a wallet. Anyone can read canaries without one.
        </p>
        <div className="choice-grid">
          <div>
            <button type="button" className="btn primary block" onClick={onMetaMask} disabled={busy}>
              Connect MetaMask
            </button>
            <p className="mute small top-gap">Your key stays in MetaMask. Each action asks you to confirm.</p>
          </div>
          <div>
            <button type="button" className="btn block" onClick={onSession} disabled={busy}>
              Use a session wallet
            </button>
            <p className="mute small top-gap">
              A throwaway testnet key, kept in this browser. Fund it from the faucet. Testnet only.
            </p>
          </div>
        </div>
      </section>
    )
  }

  const isSession = owner.kind === 'session'
  return (
    <section className="box" aria-labelledby="wallet-h">
      <Divider>
        <span id="wallet-h">00 · WALLET · {isSession ? 'SESSION' : 'METAMASK'}</span>
      </Divider>
      <div className="row-wrap">
        <div className="grow">
          <div className="label">Address</div>
          <div className="mono-num break" aria-label="Wallet address">
            {owner.address}
          </div>
        </div>
        <CopyButton label="Copy address" getText={() => owner.address} />
      </div>

      <div className="top-gap">
        <div className="label">GLM balance</div>
        <div className="mono-num">
          {balanceError ? <span className="mute">{balanceError}</span> : balance !== undefined ? `${balance} GLM` : 'Reading...'}
        </div>
        {balance === '0' && (
          <p className="mute small top-gap">
            No GLM in this wallet, so it cannot create or renew canaries. Get free test GLM from the{' '}
            <a href={FAUCET} target="_blank" rel="noreferrer noopener">
              faucet
            </a>
            .
          </p>
        )}
        {isSession && balance !== '0' && (
          <p className="mute small top-gap">
            Need more test GLM?{' '}
            <a href={FAUCET} target="_blank" rel="noreferrer noopener">
              Open the faucet
            </a>
            .
          </p>
        )}
      </div>

      <div className="row-wrap top-gap">
        {isSession ? (
          confirmForget ? (
            <>
              <span className="grow small">
                This deletes the key from this browser. Any GLM in it is lost unless you saved the key elsewhere.
              </span>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setConfirmForget(false)
                  onForget()
                }}
              >
                Yes, forget key
              </button>
              <button type="button" className="btn" onClick={() => setConfirmForget(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="btn" onClick={() => setConfirmForget(true)} disabled={busy}>
              Forget key
            </button>
          )
        ) : (
          <button type="button" className="btn" onClick={onDisconnect}>
            Disconnect
          </button>
        )}
      </div>
    </section>
  )
}
