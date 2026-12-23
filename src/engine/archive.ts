// Pre-expiry cold archival primitive (`archive.cold`): snapshots an Arkiv entity to JSON + SHA-256
// and uploads it to IPFS, S3/R2, Arweave, or a custom ArchiveUploader before TTL expiry.

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, type Hex } from "viem"

export type ArchiveSnapshot = {
  version: 1
  entityKey: Hex
  capturedAtBlock: string
  capturedAtIso: string
  entity: Record<string, unknown>
}

export type ArchiveResult = {
  uri: string
  cid?: string
  sha256: string
  bytes: number
}

export type ArchiveUploader = (args: {
  key: string
  contentType: string
  body: Uint8Array
  sha256: string
}) => Promise<{ uri: string; cid?: string }>

function jsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString()
  if (v instanceof Uint8Array) return bytesToHex(v)
  if (Array.isArray(v)) return v.map(jsonSafe)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = jsonSafe(val)
    return out
  }
  return v
}

export function buildArchiveSnapshot(entityKey: Hex, entity: Record<string, unknown>, block: bigint): {
  snapshot: ArchiveSnapshot
  body: Uint8Array
  sha256: string
} {
  const snapshot: ArchiveSnapshot = {
    version: 1,
    entityKey,
    capturedAtBlock: block.toString(),
    capturedAtIso: new Date().toISOString(),
    entity: jsonSafe(entity) as Record<string, unknown>,
  }
  const body = new TextEncoder().encode(JSON.stringify(snapshot))
  const digest = bytesToHex(sha256(body))
  return { snapshot, body, sha256: digest }
}

export async function runArchiveCold(opts: {
  entityKey: Hex
  entity: Record<string, unknown>
  block: bigint
  provider: "ipfs" | "s3" | "arweave"
  bucket?: string
  prefix?: string
  endpoint?: string
  authHeader?: string
  fetchFn?: typeof fetch
  uploader?: ArchiveUploader
}): Promise<ArchiveResult> {
  const { body, sha256: digest } = buildArchiveSnapshot(opts.entityKey, opts.entity, opts.block)
  const fileKey = `${opts.prefix ?? ""}${opts.entityKey.toLowerCase()}-${opts.block}.json`

  if (opts.uploader) {
    const res = await opts.uploader({ key: fileKey, contentType: "application/json", body, sha256: digest })
    return { ...res, sha256: digest, bytes: body.byteLength }
  }

  const fetchFn = opts.fetchFn ?? fetch
  if (opts.provider === "ipfs") {
    if (!opts.endpoint) throw new Error("archive.cold ipfs requires an endpoint URL")
    const res = await fetchFn(opts.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-opentrigger-sha256": digest,
        ...(opts.authHeader ? { authorization: opts.authHeader } : {}),
      },
      body: body as BodyInit,
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`IPFS upload failed with status ${res.status}`)
    }
    const json = (await res.json().catch(() => ({}))) as { cid?: string; IpfsHash?: string; uri?: string }
    const cid = json.cid ?? json.IpfsHash
    return {
      uri: json.uri ?? (cid ? `ipfs://${cid}` : opts.endpoint),
      cid,
      sha256: digest,
      bytes: body.byteLength,
    }
  }

  if (opts.provider === "s3") {
    if (!opts.endpoint || !opts.bucket) throw new Error("archive.cold s3 requires endpoint and bucket")
    const url = `${opts.endpoint.replace(/\/$/, "")}/${fileKey}`
    const res = await fetchFn(url, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-amz-content-sha256": digest.slice(2),
        ...(opts.authHeader ? { authorization: opts.authHeader } : {}),
      },
      body: body as BodyInit,
      signal: AbortSignal.timeout(15_000),
    })
    await res.body?.cancel().catch(() => {})
    if (!res.ok) throw new Error(`S3 upload failed with status ${res.status}`)
    return { uri: `s3://${opts.bucket}/${fileKey}`, sha256: digest, bytes: body.byteLength }
  }

  throw new Error(`archive.cold provider "${opts.provider}" requires a custom uploader`)
}
