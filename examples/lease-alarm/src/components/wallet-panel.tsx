"use client";

import { useState } from "react";
import { formatEther } from "viem";
import { FAUCET_URL, type Session } from "@/lib/arkiv";

type Props = {
  session?: Session;
  balance?: bigint;
  balanceError?: string;
  hasBrowserWallet: boolean;
  connecting: boolean;
  error?: string;
  onMetaMask: () => void;
  onSession: () => void;
  onDisconnect: () => void;
  onForget: () => void;
};

export function glm(balance: bigint): string {
  return Number(formatEther(balance)).toLocaleString(undefined, { maximumFractionDigits: 4 });
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="brut-btn bg-white"
      aria-label={copied ? "Address copied" : "Copy wallet address"}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export function WalletPanel({
  session,
  balance,
  balanceError,
  hasBrowserWallet,
  connecting,
  error,
  onMetaMask,
  onSession,
  onDisconnect,
  onForget,
}: Props) {
  const [askForget, setAskForget] = useState(false);
  const titleId = "wallet-title";

  return (
    <section aria-labelledby={titleId} className="brut space-y-5 p-5">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id={titleId} className="text-2xl font-bold uppercase">00 Wallet</h2>
        {session && (
          <span className={`pill ${session.kind === "session" ? "bg-cyan" : "bg-yellow"}`}>
            {session.kind === "session" ? "Session wallet" : "MetaMask"}
          </span>
        )}
      </div>

      {!session ? (
        <div className="space-y-4">
          <p className="font-medium">
            Pick how Private Pager signs your reminders. Both run on Arkiv Tiramisu testnet.
          </p>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-3 border-3 border-black p-4">
              <h3 className="font-bold">Use MetaMask</h3>
              <p className="text-sm">Your own wallet. You approve each transaction in MetaMask.</p>
              <button
                type="button"
                className="brut-btn bg-yellow"
                onClick={onMetaMask}
                disabled={connecting || !hasBrowserWallet}
                aria-describedby={!hasBrowserWallet ? "no-metamask" : undefined}
              >
                {connecting ? "Connecting..." : "Connect MetaMask"}
              </button>
              {!hasBrowserWallet && (
                <p id="no-metamask" className="text-sm font-bold">
                  No browser wallet found. Install MetaMask, or use a session wallet.
                </p>
              )}
            </div>
            <div className="space-y-3 border-3 border-black bg-cyan/30 p-4">
              <h3 className="font-bold">Use a session wallet</h3>
              <p className="text-sm">
                A throwaway testnet key made in this browser. No extension needed. Fund it from the faucet.
                Testnet only: never send it real value.
              </p>
              <button type="button" className="brut-btn bg-cyan" onClick={onSession} disabled={connecting}>
                Use session wallet
              </button>
            </div>
          </div>
          {error && (
            <p role="alert" className="font-bold text-red-700">
              {error}
            </p>
          )}
        </div>
      ) : (
        <div className="grid gap-5 md:grid-cols-[1fr_auto] md:items-start">
          <div className="min-w-0 space-y-4">
            <div className="space-y-2">
              <p className="text-sm font-bold uppercase">Address</p>
              <p className="break-all font-mono text-sm" aria-label={`Wallet address ${session.address}`}>
                {session.address}
              </p>
              <CopyButton text={session.address} />
            </div>
            <div className="space-y-2">
              <p className="text-sm font-bold uppercase">Balance</p>
              {balance === undefined && !balanceError && <p className="animate-pulse font-medium">Reading balance...</p>}
              {balanceError && <p className="font-bold text-red-700">{balanceError}</p>}
              {balance !== undefined && (
                <p className="text-2xl font-bold">
                  {glm(balance)} GLM
                  {balance === BigInt(0) && <span className="ml-2 pill bg-pink align-middle">No GLM yet</span>}
                </p>
              )}
              {balance === BigInt(0) && (
                <p className="text-sm">
                  Creating a reminder costs a little GLM. Get free test GLM, then the balance updates here.
                </p>
              )}
              <a
                href={FAUCET_URL}
                target="_blank"
                rel="noreferrer"
                className="brut-btn inline-block bg-yellow no-underline text-black"
              >
                Get test GLM
              </a>
            </div>
          </div>

          <div className="flex flex-col gap-3">
            {session.kind === "metamask" ? (
              <button type="button" className="brut-btn bg-white" onClick={onDisconnect}>
                Disconnect
              </button>
            ) : !askForget ? (
              <button type="button" className="brut-btn bg-white" onClick={() => setAskForget(true)}>
                Forget this wallet
              </button>
            ) : (
              <div role="alertdialog" aria-label="Confirm forget" className="flex flex-col gap-3 border-3 border-black bg-pink/40 p-3"
                onKeyDown={(e) => {
                  if (e.key === "Escape") setAskForget(false);
                }}
              >
                <p className="text-sm font-bold">Its key is deleted from this browser. Any GLM in it is lost to you.</p>
                <button type="button" className="brut-btn bg-pink" autoFocus onClick={onForget}>
                  Yes, forget it
                </button>
                <button type="button" className="brut-btn bg-white" onClick={() => setAskForget(false)}>
                  Keep it
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
