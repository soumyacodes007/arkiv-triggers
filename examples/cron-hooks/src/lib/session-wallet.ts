// Session wallet: a throwaway key kept in this browser's localStorage, for testnet use only.
// Anyone with access to this browser profile can read the key. Never put real funds in it.
import type { Hex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"

const STORAGE_KEY = "cron-hooks.session-key"
const KEY_PATTERN = /^0x[0-9a-fA-F]{64}$/

export function loadSessionKey(): Hex | null {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY)
    return v && KEY_PATTERN.test(v) ? (v as Hex) : null
  } catch {
    return null // storage blocked (private window, cleared site data)
  }
}

export function createSessionKey(): Hex {
  const key = generatePrivateKey()
  try {
    window.localStorage.setItem(STORAGE_KEY, key)
  } catch {
    throw new Error("This browser blocks site storage, so a session wallet cannot be kept. Use MetaMask instead.")
  }
  return key
}

export function forgetSessionKey(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // nothing stored, nothing to forget
  }
}

export function addressOf(key: Hex): `0x${string}` {
  return privateKeyToAccount(key).address
}
