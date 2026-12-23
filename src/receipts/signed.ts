// `receiptMode: "signed"` + hourly on-chain Merkle root anchoring (cuts high-volume gas >85%).
// Strictly browser-safe (zero node:* imports) and uses explicit `: Schema` annotations.

import {
  type CreateEntityParameters,
  ExpirationTime,
  type Schema,
  bytes,
  defineSchema,
  i32,
  str,
  u64,
} from "@arkiv-network/sdk"
import { type Hex, encodePacked, hexToBytes, isAddressEqual, keccak256, recoverMessageAddress, stringToBytes } from "viem"
import { type QueriedEntity, checkAttributes } from "../schema"

export const TYPES_ANCHOR = {
  anchor: "trg.anchor",
} as const

export const ANCHOR_SCHEMA_VERSION = 1

export const MerkleAnchorSchema: Schema = defineSchema({
  type: str().indexed(),
  v: i32().indexed(),
  root: str().indexed(),
  count: u64().indexed(),
  fromblock: u64().indexed(),
  toblock: u64().indexed(),
  worker: str().indexed(),
  payload: bytes(),
})

export type SignedReceiptPayload = {
  workflow: Hex
  ruleCreator: Hex
  runId: string
  stepId: string
  action: string
  status: "ok" | "failed" | "skipped" | "shadow" | "timed_out" | "compensated"
  deadline: string
  firedAt: string
  worker: Hex
  result: Record<string, unknown>
  reason: string
}

export type SignedReceipt = {
  payload: SignedReceiptPayload
  receiptHash: Hex
  signature: Hex
}

export type AnchorEntity = {
  key: Hex
  worker: Hex
  root: Hex
  count: bigint
  fromBlock: bigint
  toBlock: bigint
  createdAt: bigint
  metadata: Record<string, unknown>
}

export type MerkleTree = {
  root: Hex
  layers: Hex[][]
}

const enc = new TextEncoder()

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k]
      if (val !== undefined) out[k] = sortKeys(val)
    }
    return out
  }
  return v
}

export function canonicalReceiptJson(payload: SignedReceiptPayload): string {
  return JSON.stringify(sortKeys(payload))
}

export function hashSignedReceipt(payload: SignedReceiptPayload): Hex {
  return keccak256(stringToBytes(canonicalReceiptJson(payload)))
}

/** Signs a receipt payload off-chain with the worker's EIP-191 signer. */
export async function createSignedReceipt(
  payload: SignedReceiptPayload,
  signer: { signMessage(args: { message: string }): Promise<Hex> },
): Promise<SignedReceipt> {
  const receiptHash = hashSignedReceipt(payload)
  const signature = await signer.signMessage({ message: receiptHash })
  return { payload, receiptHash, signature }
}

/** Verifies integrity & signer authenticity of an off-chain signed receipt. */
export async function verifySignedReceipt(
  receipt: SignedReceipt,
  trustedWorkers?: readonly Hex[],
): Promise<{ ok: true; worker: Hex } | { ok: false; reason: string }> {
  const expected = hashSignedReceipt(receipt.payload)
  if (expected.toLowerCase() !== receipt.receiptHash.toLowerCase()) {
    return { ok: false, reason: "receipt payload hash mismatch" }
  }
  let recovered: Hex
  try {
    recovered = await recoverMessageAddress({ message: receipt.receiptHash, signature: receipt.signature })
  } catch {
    return { ok: false, reason: "malformed EIP-191 receipt signature" }
  }
  if (!isAddressEqual(recovered, receipt.payload.worker)) {
    return { ok: false, reason: `signature recovered ${recovered}, expected worker ${receipt.payload.worker}` }
  }
  if (trustedWorkers && !trustedWorkers.some((w) => isAddressEqual(w, recovered))) {
    return { ok: false, reason: `worker ${recovered} is not in trustedWorkers` }
  }
  return { ok: true, worker: recovered }
}

/** Deterministic sorted-pair keccak256 hash (OpenZeppelin-compatible Merkle combinator). */
function hashPair(a: Hex, b: Hex): Hex {
  const [x, y] = a.toLowerCase() <= b.toLowerCase() ? [a, b] : [b, a]
  return keccak256(encodePacked(["bytes32", "bytes32"], [x, y]))
}

export function buildMerkleTree(leaves: readonly Hex[]): MerkleTree {
  if (!leaves.length) throw new Error("cannot build Merkle tree from empty leaves")
  const layers: Hex[][] = [[...leaves]]
  while (layers[layers.length - 1].length > 1) {
    const cur = layers[layers.length - 1]
    const next: Hex[] = []
    for (let i = 0; i < cur.length; i += 2) {
      const left = cur[i]
      const right = i + 1 < cur.length ? cur[i + 1] : left
      next.push(hashPair(left, right))
    }
    layers.push(next)
  }
  return { root: layers[layers.length - 1][0], layers }
}

export function getMerkleProof(tree: MerkleTree, leafIndex: number): Hex[] {
  if (leafIndex < 0 || leafIndex >= tree.layers[0].length) {
    throw new RangeError(`leafIndex ${leafIndex} out of bounds`)
  }
  const proof: Hex[] = []
  let idx = leafIndex
  for (let level = 0; level < tree.layers.length - 1; level++) {
    const cur = tree.layers[level]
    const siblingIdx = idx % 2 === 0 ? idx + 1 : idx - 1
    proof.push(siblingIdx < cur.length ? cur[siblingIdx] : cur[idx])
    idx = Math.floor(idx / 2)
  }
  return proof
}

export function verifyMerkleProof(leaf: Hex, proof: readonly Hex[], root: Hex): boolean {
  let computed = leaf
  for (const sibling of proof) {
    computed = hashPair(computed, sibling)
  }
  return computed.toLowerCase() === root.toLowerCase()
}

export function anchorToCreate(input: {
  root: Hex
  count: number
  fromBlock: bigint
  toBlock: bigint
  worker: Hex
  metadata?: Record<string, unknown>
  retentionDays?: number
}): CreateEntityParameters<typeof MerkleAnchorSchema> {
  const values = {
    type: str(TYPES_ANCHOR.anchor),
    v: i32(ANCHOR_SCHEMA_VERSION),
    root: str(input.root.toLowerCase()),
    count: u64(BigInt(input.count)),
    fromblock: u64(input.fromBlock),
    toblock: u64(input.toBlock),
    worker: str(input.worker.toLowerCase()),
    payload: bytes(enc.encode(JSON.stringify(input.metadata ?? {}))),
  }
  checkAttributes(values)
  return {
    schema: MerkleAnchorSchema,
    values,
    expiration: ExpirationTime.fromDays(input.retentionDays ?? 90),
  }
}

export function parseAnchor(e: QueriedEntity): AnchorEntity | undefined {
  const a = e.$attributes ?? e.attributes ?? {}
  if (a.type?.value !== TYPES_ANCHOR.anchor) return undefined
  const rawVal = a.payload?.value
  let raw: Uint8Array | undefined
  if (rawVal instanceof Uint8Array) raw = rawVal
  else if (typeof rawVal === "string" && rawVal.startsWith("0x")) {
    try {
      raw = hexToBytes(rawVal as Hex)
    } catch {
      raw = undefined
    }
  } else raw = e.payload
  let metadata: Record<string, unknown> = {}
  try {
    if (raw?.length) metadata = JSON.parse(new TextDecoder().decode(raw))
  } catch {}
  return {
    key: (e.$key ?? e.key)!,
    worker: (e.$creator ?? e.creator)!,
    root: a.root?.value as Hex,
    count: BigInt(a.count?.value as bigint | number | string),
    fromBlock: BigInt(a.fromblock?.value as bigint | number | string),
    toBlock: BigInt(a.toblock?.value as bigint | number | string),
    createdAt: e.$createdAt ?? e.createdAt ?? 0n,
    metadata,
  }
}

export type AnchorBatchResult = {
  root: Hex
  count: number
  fromBlock: bigint
  toBlock: bigint
  createParams: CreateEntityParameters<typeof MerkleAnchorSchema>
  proofsByHash: Map<Hex, Hex[]>
}

/**
 * Buffers off-chain `SignedReceipt`s and emits a single hourly (or max-size) on-chain `trg.anchor`
 * Merkle root transaction with inclusion proofs for every receipt in the batch.
 */
export class MerkleAnchorBatcher {
  readonly #buffer: SignedReceipt[] = []
  readonly #windowMs: number
  readonly #maxBatchSize: number
  readonly #now: () => number
  #openedAtMs?: number

  constructor(
    private readonly workerAddress: Hex,
    opts: { windowMs?: number; maxBatchSize?: number; now?: () => number } = {},
  ) {
    this.#windowMs = opts.windowMs ?? 3_600_000 // 1 hour default
    this.#maxBatchSize = opts.maxBatchSize ?? 1_000
    this.#now = opts.now ?? Date.now
  }

  get pendingCount(): number {
    return this.#buffer.length
  }

  add(receipt: SignedReceipt): void {
    if (this.#openedAtMs === undefined) this.#openedAtMs = this.#now()
    this.#buffer.push(receipt)
  }

  shouldFlush(nowMs = this.#now()): boolean {
    if (!this.#buffer.length) return false
    if (this.#buffer.length >= this.#maxBatchSize) return true
    return this.#openedAtMs !== undefined && nowMs - this.#openedAtMs >= this.#windowMs
  }

  flush(force = false, nowMs = this.#now()): AnchorBatchResult | undefined {
    if (!this.#buffer.length) return undefined
    if (!force && !this.shouldFlush(nowMs)) return undefined

    const batch = this.#buffer.splice(0, this.#buffer.length)
    this.#openedAtMs = undefined
    const leaves = batch.map((r) => r.receiptHash)
    const tree = buildMerkleTree(leaves)

    let fromBlock = BigInt(batch[0].payload.firedAt)
    let toBlock = fromBlock
    for (const r of batch) {
      const b = BigInt(r.payload.firedAt)
      if (b < fromBlock) fromBlock = b
      if (b > toBlock) toBlock = b
    }

    const proofsByHash = new Map<Hex, Hex[]>()
    leaves.forEach((leaf, idx) => proofsByHash.set(leaf, getMerkleProof(tree, idx)))

    return {
      root: tree.root,
      count: batch.length,
      fromBlock,
      toBlock,
      createParams: anchorToCreate({
        root: tree.root,
        count: batch.length,
        fromBlock,
        toBlock,
        worker: this.workerAddress,
      }),
      proofsByHash,
    }
  }
}
