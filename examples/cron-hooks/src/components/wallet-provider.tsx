"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import type { Hex } from "viem"
import { readTriggers, triggersForInjected, triggersForSessionKey, type Writer } from "@/lib/arkiv"
import { addressOf, createSessionKey, forgetSessionKey, loadSessionKey } from "@/lib/session-wallet"
import { connectWallet, getEthereum, type Eip1193 } from "@/lib/wallet"

export type LiveState = "off" | "connecting" | "live" | "reconnecting"
export type ActiveWallet = { source: "metamask" | "session"; address: `0x${string}` }

type WalletContextValue = {
  /** The account the app writes with, or null when no wallet is chosen. */
  active: ActiveWallet | null
  /** The session wallet's address, if one exists in this browser (even when not active). */
  sessionAddress: `0x${string}` | null
  /** Live updates from Arkiv for the active account. */
  live: LiveState
  connectMetaMask: () => Promise<void>
  activateSession: () => void
  forgetSession: () => void
  disconnect: () => void
  /** A write client for the active account, or null. Writes must go through withWriteQueue. */
  writer: () => Writer | null
  /** Registers a callback that runs whenever Arkiv reports a change for the active account. */
  subscribe: (cb: () => void) => () => void
}

const WalletContext = createContext<WalletContextValue | null>(null)

export function WalletProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<ActiveWallet | null>(null)
  // The stored session key is read on the client only, once, when the provider first renders there.
  const [sessionAddress, setSessionAddress] = useState<`0x${string}` | null>(() => {
    const stored = typeof window === "undefined" ? null : loadSessionKey()
    return stored ? addressOf(stored) : null
  })
  const [live, setLive] = useState<LiveState>("off")

  // Keys and the injected provider stay in refs: they are never rendered and never re-created on render.
  const ethRef = useRef<Eip1193 | null>(null)
  const keyRef = useRef<Hex | null>(null)
  const listeners = useRef(new Set<() => void>())

  const notify = useCallback(() => listeners.current.forEach((cb) => cb()), [])

  // One watch subscription for the active account; every view refreshes from the same events.
  const activeAddress = active?.address
  useEffect(() => {
    if (!activeAddress) return
    const stop = readTriggers().watch({
      creator: activeAddress,
      minIntervalMs: 8000,
      onStatus: (s) => setLive(s),
      onError: () => setLive("reconnecting"),
      onRule: () => notify(),
      onReceipt: (r) => {
        notify()
        const job = `${r.rule.slice(0, 10)}…`
        if (r.status === "ok") {
          toast.success("Job delivered", {
            description: `${job} got HTTP ${r.result.code ?? "OK"}${r.result.latencyMs !== undefined ? ` in ${r.result.latencyMs} ms` : ""}.`,
          })
        } else if (r.status === "failed") {
          toast.error("Delivery failed", { description: `${job} ${r.result.error ?? r.reason}` })
        } else {
          toast.message("Job skipped", { description: `${job} ${r.reason}` })
        }
      },
    })
    return stop
  }, [activeAddress, notify])

  // If the MetaMask account changes, the old account is no longer the one we write with.
  useEffect(() => {
    const eth = getEthereum()
    if (!eth?.on) return
    const onAccounts = () => {
      setActive((a) => (a?.source === "metamask" ? null : a))
      toast.message("MetaMask account changed", { description: "Connect again to keep scheduling jobs." })
    }
    eth.on("accountsChanged", onAccounts)
    return () => eth.removeListener?.("accountsChanged", onAccounts)
  }, [])

  const connectMetaMask = useCallback(async () => {
    const { eth, address } = await connectWallet()
    ethRef.current = eth
    setActive({ source: "metamask", address })
  }, [])

  const activateSession = useCallback(() => {
    let key = keyRef.current ?? loadSessionKey()
    if (!key) {
      key = createSessionKey()
      keyRef.current = key
    }
    const address = addressOf(key)
    setSessionAddress(address)
    setActive({ source: "session", address })
  }, [])

  const forgetSession = useCallback(() => {
    forgetSessionKey()
    keyRef.current = null
    setSessionAddress(null)
    setActive((a) => (a?.source === "session" ? null : a))
  }, [])

  const disconnect = useCallback(() => {
    setActive(null)
    setLive("off")
  }, [])

  const writer = useCallback((): Writer | null => {
    if (!active) return null
    if (active.source === "session") {
      const key = keyRef.current ?? loadSessionKey()
      return key ? triggersForSessionKey(key) : null
    }
    const eth = ethRef.current ?? getEthereum()
    return eth ? triggersForInjected(eth, active.address) : null
  }, [active])

  const subscribe = useCallback((cb: () => void) => {
    listeners.current.add(cb)
    return () => {
      listeners.current.delete(cb)
    }
  }, [])

  const value = useMemo<WalletContextValue>(
    () => ({
      active,
      sessionAddress,
      live: active ? live : "off",
      connectMetaMask,
      activateSession,
      forgetSession,
      disconnect,
      writer,
      subscribe,
    }),
    [active, sessionAddress, live, connectMetaMask, activateSession, forgetSession, disconnect, writer, subscribe],
  )

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>
}

export function useWallet(): WalletContextValue {
  const v = useContext(WalletContext)
  if (!v) throw new Error("useWallet must be used inside WalletProvider")
  return v
}

/** Runs `cb` whenever Arkiv reports a change for the active account (and once it is set up). */
export function useOnChainChange(cb: () => void) {
  const { subscribe } = useWallet()
  const latest = useRef(cb)
  useEffect(() => {
    latest.current = cb
  })
  useEffect(() => subscribe(() => latest.current()), [subscribe])
}
