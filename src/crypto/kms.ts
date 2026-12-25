// KMS / HSM remote secp256k1 SignerProvider implementations (AWS KMS, GCP Cloud KMS,
// HashiCorp Vault Transit, Turnkey). Never exports or touches a raw private key.
// Browser-safe (zero node:* imports, zero Buffer usage, zero vendor SDK dependencies).

import {
  type Hex,
  type TransactionSerializable,
  hashMessage,
  hashTypedData,
  hexToBytes,
  keccak256,
  recoverAddress,
  serializeTransaction,
} from "viem"
import type { SignerProvider } from "./signer"

export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
export const SECP256K1_HALF_N = SECP256K1_N >> 1n

export class KmsSignerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "KmsSignerError"
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function readDerLength(der: Uint8Array, offset: number): { length: number; next: number } {
  const first = der[offset]
  if (first === undefined) throw new KmsSignerError("truncated DER signature length")
  if ((first & 0x80) === 0) return { length: first, next: offset + 1 }
  const count = first & 0x7f
  if (count === 0 || count > 2 || offset + 1 + count > der.length) {
    throw new KmsSignerError("invalid DER signature length encoding")
  }
  let length = 0
  for (let i = 0; i < count; i++) length = (length << 8) | der[offset + 1 + i]!
  return { length, next: offset + 1 + count }
}

function readDerInteger(der: Uint8Array, offset: number): { value: bigint; next: number } {
  if (der[offset] !== 0x02) throw new KmsSignerError("expected ASN.1 INTEGER tag (0x02)")
  const { length, next } = readDerLength(der, offset + 1)
  if (length === 0 || next + length > der.length) throw new KmsSignerError("invalid DER INTEGER length")
  const slice = der.subarray(next, next + length)
  if (slice.length > 1 && slice[0] === 0x00 && (slice[1]! & 0x80) === 0) {
    throw new KmsSignerError("non-minimal DER INTEGER padding")
  }
  if ((slice[0]! & 0x80) !== 0) {
    throw new KmsSignerError("negative DER INTEGER is invalid for ECDSA")
  }
  let value = 0n
  for (let i = 0; i < slice.length; i++) value = (value << 8n) | BigInt(slice[i]!)
  return { value, next: next + length }
}

/** Parses an ASN.1 DER-encoded ECDSA signature (`SEQUENCE { r INTEGER, s INTEGER }`). */
export function parseDerSignature(der: Uint8Array): { r: bigint; s: bigint } {
  if (der.length < 8 || der[0] !== 0x30) {
    throw new KmsSignerError("invalid DER signature: expected ASN.1 SEQUENCE (0x30)")
  }
  const seq = readDerLength(der, 1)
  if (seq.next + seq.length !== der.length) {
    throw new KmsSignerError("invalid DER signature: SEQUENCE length mismatch")
  }
  const r = readDerInteger(der, seq.next)
  const s = readDerInteger(der, r.next)
  if (s.next !== der.length) {
    throw new KmsSignerError("invalid DER signature: trailing bytes after s")
  }
  if (r.value <= 0n || r.value >= SECP256K1_N) {
    throw new KmsSignerError("invalid ECDSA r component out of range")
  }
  if (s.value <= 0n || s.value >= SECP256K1_N) {
    throw new KmsSignerError("invalid ECDSA s component out of range")
  }
  return { r: r.value, s: s.value }
}

/** Canonicalizes secp256k1 `s` to EIP-2 low-S form (`s <= N/2`). */
export function normalizeLowS(s: bigint): bigint {
  if (s <= 0n || s >= SECP256K1_N) {
    throw new KmsSignerError("ECDSA s component out of secp256k1 range")
  }
  return s > SECP256K1_HALF_N ? SECP256K1_N - s : s
}

function to32ByteHex(n: bigint): Hex {
  if (n < 0n) throw new KmsSignerError("cannot encode negative bigint as uint256 hex")
  const raw = n.toString(16)
  if (raw.length > 64) throw new KmsSignerError("ECDSA scalar exceeds 32 bytes")
  return `0x${raw.padStart(64, "0")}` as Hex
}

/**
 * Normalizes `(r, s)` to low-S, recovers both `yParity = 0` and `yParity = 1`, and returns the
 * canonical signature matching `expectedAddress`. Fails closed if neither recovers to it.
 */
export async function recoverSecp256k1Signature(
  digest: Hex,
  rBig: bigint,
  sBig: bigint,
  expectedAddress: Hex,
): Promise<{ r: Hex; s: Hex; yParity: 0 | 1; signature: Hex }> {
  if (rBig <= 0n || rBig >= SECP256K1_N) {
    throw new KmsSignerError("ECDSA r component out of secp256k1 range")
  }
  const sLow = normalizeLowS(sBig)
  const r = to32ByteHex(rBig)
  const s = to32ByteHex(sLow)
  const target = expectedAddress.toLowerCase()

  for (const yParity of [0, 1] as const) {
    const vHex = yParity === 0 ? "1b" : "1c"
    const signature = `${r}${s.slice(2)}${vHex}` as Hex
    const recovered = await recoverAddress({ hash: digest, signature })
    if (recovered.toLowerCase() === target) {
      return { r, s, yParity, signature }
    }
  }
  throw new KmsSignerError(`KMS signature does not recover to expected address ${expectedAddress}`)
}

function createDigestKmsSigner(params: {
  address: Hex
  signDigest: (digest: Hex) => Promise<{ r: bigint; s: bigint }>
}): SignerProvider {
  const { address, signDigest } = params

  const signDigestRecovered = async (digest: Hex) => {
    const { r, s } = await signDigest(digest)
    return recoverSecp256k1Signature(digest, r, s, address)
  }

  return {
    address,
    async signHash(hash: Hex): Promise<Hex> {
      return (await signDigestRecovered(hash)).signature
    },
    async signMessage({ message }): Promise<Hex> {
      return (await signDigestRecovered(hashMessage(message))).signature
    },
    async signTypedData(typedData: Record<string, unknown>): Promise<Hex> {
      return (await signDigestRecovered(hashTypedData(typedData as any))).signature
    },
    async signTransaction(tx: TransactionSerializable): Promise<Hex> {
      const digest = keccak256(serializeTransaction(tx))
      const { r, s, yParity } = await signDigestRecovered(digest)
      return serializeTransaction(tx, { r, s, yParity })
    },
  }
}

export type AwsKmsSignerOptions = {
  address: Hex
  keyId: string
  /** Calls AWS KMS SignCommand with `MessageType: "DIGEST"`, `SigningAlgorithm: "ECDSA_SHA_256"`. */
  signDigest: (args: { keyId: string; digest: Uint8Array }) => Promise<Uint8Array>
}

export function AwsKmsSigner(opts: AwsKmsSignerOptions): SignerProvider {
  return createDigestKmsSigner({
    address: opts.address,
    async signDigest(digest) {
      const der = await opts.signDigest({ keyId: opts.keyId, digest: hexToBytes(digest) })
      return parseDerSignature(der)
    },
  })
}

export type GcpKmsSignerOptions = {
  address: Hex
  keyVersionName: string
  /** Calls GCP Cloud KMS asymmetricSign with `digest: { sha256 }`. */
  signDigest: (args: { name: string; sha256: Uint8Array }) => Promise<Uint8Array>
}

export function GcpKmsSigner(opts: GcpKmsSignerOptions): SignerProvider {
  return createDigestKmsSigner({
    address: opts.address,
    async signDigest(digest) {
      const der = await opts.signDigest({ name: opts.keyVersionName, sha256: hexToBytes(digest) })
      return parseDerSignature(der)
    },
  })
}

export type VaultTransitSignerOptions = {
  address: Hex
  endpoint: string
  token: string
  keyName: string
  fetch?: typeof fetch
}

export function VaultTransitSigner(opts: VaultTransitSignerOptions): SignerProvider {
  const fetchFn = opts.fetch ?? globalThis.fetch
  const url = `${opts.endpoint.replace(/\/$/, "")}/v1/transit/sign/${encodeURIComponent(opts.keyName)}`
  return createDigestKmsSigner({
    address: opts.address,
    async signDigest(digest) {
      const res = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Vault-Token": opts.token,
        },
        body: JSON.stringify({
          input: bytesToBase64(hexToBytes(digest)),
          prehashed: true,
          marshaling_algorithm: "asn1",
        }),
      })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new KmsSignerError(`Vault Transit sign failed with HTTP ${res.status}`)
      }
      const json = (await res.json()) as { data?: { signature?: string } }
      const rawSig = json.data?.signature
      if (!rawSig) throw new KmsSignerError("Vault Transit response missing data.signature")
      const stripped = rawSig.replace(/^vault:v\d+:/, "")
      return parseDerSignature(base64ToBytes(stripped))
    },
  })
}

export type TurnkeySignerOptions = {
  address: Hex
  /** Calls Turnkey `signRawPayload` with hex payload (no `0x` prefix) and returns `{ r, s, v? }`. */
  signRawPayload: (payloadHexNo0x: string) => Promise<{ r: string; s: string; v?: string }>
}

function parseHexScalar(v: string, label: string): bigint {
  const clean = v.startsWith("0x") || v.startsWith("0X") ? v.slice(2) : v
  if (!/^[0-9a-fA-F]{1,64}$/.test(clean)) {
    throw new KmsSignerError(`invalid Turnkey ${label} scalar`)
  }
  return BigInt(`0x${clean}`)
}

export function TurnkeySigner(opts: TurnkeySignerOptions): SignerProvider {
  return createDigestKmsSigner({
    address: opts.address,
    async signDigest(digest) {
      const res = await opts.signRawPayload(digest.slice(2))
      return {
        r: parseHexScalar(res.r, "r"),
        s: parseHexScalar(res.s, "s"),
      }
    },
  })
}
