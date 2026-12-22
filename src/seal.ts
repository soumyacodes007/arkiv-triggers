// Sealing a Telegram chat ID, webhook URL, or header secret so only the target worker can read it.
//
// v1 (`sealed:v1:`): ECIES (X25519 + HKDF-SHA256 + XChaCha20-Poly1305) with key derived from workerPrivateKey.
// v2 (`sealed:v2:`): Adds Authenticated Associated Data (AAD) binding (creator, worker, field, app) to block
//   ciphertext transplant attacks across rules, and decouples SealKeyProvider from the EVM signing key so
//   workers can use AWS/GCP KMS or Vault for signing while rotating sealing keys independently.

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js"
import { randomBytes } from "@noble/ciphers/utils.js"
import { x25519 } from "@noble/curves/ed25519.js"
import { hkdf } from "@noble/hashes/hkdf.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, hexToBytes, type Hex } from "viem"
import { SEALED_PREFIX, SEALED_V2_PREFIX } from "./schema"

export { SEALED_V2_PREFIX }

const enc = new TextEncoder()
const dec = new TextDecoder()
const INFO_V1 = enc.encode("arkiv-triggers/seal/v1")
const INFO_V2 = enc.encode("opentrigger/seal/v2")

export class SealError extends Error {}

export type SealAad = {
  creator: Hex
  worker: Hex
  field: string
  app?: string
}

export type SealKeyProvider = {
  /** Monotonic version published in trg.worker heartbeat (`sealkeyver`). */
  version: number
  /** Active X25519 public key (0x + 64 hex chars). */
  publicKey: Hex
  /** Active private key followed by previous keys for zero-downtime rotation. */
  decryptKeys: readonly { secretKey: Uint8Array; publicKey: Hex }[]
}

/** A worker's sealing key pair, derived from its wallet key so v1 survives restarts with no extra secret. */
export function workerSealKeys(workerPrivateKey: Hex): { secretKey: Uint8Array; publicKey: Hex } {
  const secretKey = hkdf(sha256, hexToBytes(workerPrivateKey), enc.encode("arkiv-triggers/seal-key/v1"), enc.encode("x25519"), 32)
  return { secretKey, publicKey: bytesToHex(x25519.getPublicKey(secretKey)) }
}

/** Builds a decoupled SealKeyProvider from an independent 32-byte X25519 secret (KMS-compatible). */
export function sealKeyProviderFromRaw(
  secretHex: Hex,
  opts: { version?: number; previousSecrets?: readonly Hex[] } = {},
): SealKeyProvider {
  const toPair = (hex: Hex) => {
    const secretKey = hexToBytes(hex)
    if (secretKey.length !== 32) throw new SealError("a sealing private key must be 32 bytes (0x + 64 hex characters)")
    return { secretKey, publicKey: bytesToHex(x25519.getPublicKey(secretKey)) }
  }
  const active = toPair(secretHex)
  const previous = (opts.previousSecrets ?? []).map(toPair)
  return {
    version: opts.version ?? 1,
    publicKey: active.publicKey,
    decryptKeys: [active, ...previous],
  }
}

/** Builds a SealKeyProvider from a local worker wallet private key (legacy fallback). */
export function sealKeyProviderFromWorkerKey(workerPrivateKey: Hex, opts: { version?: number } = {}): SealKeyProvider {
  const pair = workerSealKeys(workerPrivateKey)
  return {
    version: opts.version ?? 1,
    publicKey: pair.publicKey,
    decryptKeys: [pair],
  }
}

function streamKey(shared: Uint8Array, ephemeralPublic: Uint8Array, recipientPublic: Uint8Array, info: Uint8Array) {
  const salt = new Uint8Array(64)
  salt.set(ephemeralPublic, 0)
  salt.set(recipientPublic, 32)
  return hkdf(sha256, shared, salt, info, 32)
}

function aadBytes(aad: SealAad): Uint8Array {
  return enc.encode(
    JSON.stringify({
      app: (aad.app ?? "arkiv-triggers").toLowerCase(),
      creator: aad.creator.toLowerCase(),
      field: aad.field.toLowerCase(),
      worker: aad.worker.toLowerCase(),
    }),
  )
}

// base64url without Buffer, so sealing also works in the browser (the dashboard seals chat IDs).
const b64u = {
  encode: (b: Uint8Array) => {
    let s = ""
    for (const x of b) s += String.fromCharCode(x)
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  },
  decode: (s: string) => {
    const t = s.replace(/-/g, "+").replace(/_/g, "/")
    const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4))
    return Uint8Array.from(bin, (c) => c.charCodeAt(0))
  },
}

/** Encrypts `text` (v1 format, no AAD). Kept for backwards compatibility. */
export function sealForWorker(text: string, workerSealKey: Hex): string {
  const recipient = hexToBytes(workerSealKey)
  if (recipient.length !== 32) throw new SealError("a worker sealing key is 32 bytes (0x + 64 hex characters)")
  const ephemeralSecret = randomBytes(32)
  const ephemeralPublic = x25519.getPublicKey(ephemeralSecret)
  const key = streamKey(x25519.getSharedSecret(ephemeralSecret, recipient), ephemeralPublic, recipient, INFO_V1)
  const nonce = randomBytes(24)
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(enc.encode(text))
  const out = new Uint8Array(32 + 24 + ciphertext.length)
  out.set(ephemeralPublic, 0)
  out.set(nonce, 32)
  out.set(ciphertext, 56)
  return SEALED_PREFIX + b64u.encode(out)
}

/**
 * Encrypts `text` using v2 format with AAD binding (`creator`, `worker`, `field`, `app`).
 * Prevents copying a valid ciphertext from one rule/user into another.
 */
export function sealForWorkerV2(text: string, workerSealKey: Hex, aad: SealAad): string {
  const recipient = hexToBytes(workerSealKey)
  if (recipient.length !== 32) throw new SealError("a worker sealing key is 32 bytes (0x + 64 hex characters)")
  const ephemeralSecret = randomBytes(32)
  const ephemeralPublic = x25519.getPublicKey(ephemeralSecret)
  const key = streamKey(x25519.getSharedSecret(ephemeralSecret, recipient), ephemeralPublic, recipient, INFO_V2)
  const nonce = randomBytes(24)
  const ciphertext = xchacha20poly1305(key, nonce, aadBytes(aad)).encrypt(enc.encode(text))
  const out = new Uint8Array(32 + 24 + ciphertext.length)
  out.set(ephemeralPublic, 0)
  out.set(nonce, 32)
  out.set(ciphertext, 56)
  return SEALED_V2_PREFIX + b64u.encode(out)
}

/** Opens a v1 sealed value using a raw worker private key. */
export function openSealed(sealed: string, workerPrivateKey: Hex): string {
  return openSealedV1WithProvider(sealed, sealKeyProviderFromWorkerKey(workerPrivateKey))
}

function openSealedV1WithProvider(sealed: string, provider: SealKeyProvider): string {
  if (!sealed.startsWith(SEALED_PREFIX)) throw new SealError("not a sealed value")
  const raw = b64u.decode(sealed.slice(SEALED_PREFIX.length))
  if (raw.length < 56 + 16) throw new SealError("sealed value is too short")
  const ephemeralPublic = raw.slice(0, 32)
  const nonce = raw.slice(32, 56)
  const body = raw.slice(56)
  for (const kp of provider.decryptKeys) {
    try {
      const key = streamKey(x25519.getSharedSecret(kp.secretKey, ephemeralPublic), ephemeralPublic, hexToBytes(kp.publicKey), INFO_V1)
      return dec.decode(xchacha20poly1305(key, nonce).decrypt(body))
    } catch {}
  }
  throw new SealError("cannot open: sealed to a different worker, or tampered with")
}

/** Opens a v2 sealed value, verifying both the sealing key and exact AAD context. */
export function openSealedV2(sealed: string, provider: SealKeyProvider, aad: SealAad): string {
  if (!sealed.startsWith(SEALED_V2_PREFIX)) throw new SealError("not a v2 sealed value")
  const raw = b64u.decode(sealed.slice(SEALED_V2_PREFIX.length))
  if (raw.length < 56 + 16) throw new SealError("sealed value is too short")
  const ephemeralPublic = raw.slice(0, 32)
  const nonce = raw.slice(32, 56)
  const body = raw.slice(56)
  const aadBuf = aadBytes(aad)
  for (const kp of provider.decryptKeys) {
    try {
      const key = streamKey(x25519.getSharedSecret(kp.secretKey, ephemeralPublic), ephemeralPublic, hexToBytes(kp.publicKey), INFO_V2)
      return dec.decode(xchacha20poly1305(key, nonce, aadBuf).decrypt(body))
    } catch {}
  }
  throw new SealError("cannot open: sealed to a different worker, context mismatch, or tampered with")
}

/** Opens either `sealed:v2:` (requires AAD) or legacy `sealed:v1:` using the provided SealKeyProvider. */
export function openSealedAny(sealed: string, provider: SealKeyProvider, aad?: SealAad): string {
  if (sealed.startsWith(SEALED_V2_PREFIX)) {
    if (!aad) throw new SealError("sealed:v2 values require AAD context (creator, worker, field)")
    return openSealedV2(sealed, provider, aad)
  }
  return openSealedV1WithProvider(sealed, provider)
}
