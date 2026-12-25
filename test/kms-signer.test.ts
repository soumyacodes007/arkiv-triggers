import assert from "node:assert/strict"
import test from "node:test"
import { type Hex, hexToBytes, recoverMessageAddress, recoverTransactionAddress, recoverTypedDataAddress } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import {
  AwsKmsSigner,
  GcpKmsSigner,
  KmsSignerError,
  SECP256K1_HALF_N,
  SECP256K1_N,
  TurnkeySigner,
  VaultTransitSigner,
  WEBHOOK_HEADERS,
  normalizeLowS,
  parseDerSignature,
  signWebhook,
  toViemAccount,
  verifyWebhook,
} from "../src/index"

const TEST_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex
const TEST_ACCT = privateKeyToAccount(TEST_PK)

function encodeDerInt(value: bigint): number[] {
  let hex = value.toString(16)
  if (hex.length % 2 === 1) hex = "0" + hex
  const bytes = [...hexToBytes(`0x${hex}` as Hex)]
  if (bytes[0]! & 0x80) bytes.unshift(0x00)
  return [0x02, bytes.length, ...bytes]
}

function encodeDerSig(r: bigint, s: bigint): Uint8Array {
  const body = [...encodeDerInt(r), ...encodeDerInt(s)]
  return new Uint8Array([0x30, body.length, ...body])
}

async function rawSignToDer(digest: Uint8Array, flipHighS = false): Promise<Uint8Array> {
  const hash = `0x${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex
  const sig = await TEST_ACCT.sign!({ hash })
  const r = BigInt(sig.slice(0, 66))
  let s = BigInt(`0x${sig.slice(66, 130)}`)
  if (flipHighS) s = SECP256K1_N - s
  return encodeDerSig(r, s)
}

test("parseDerSignature and normalizeLowS handle valid, high-S, and malformed inputs", () => {
  const r = 0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdefn
  const highS = SECP256K1_HALF_N + 42n
  const der = encodeDerSig(r, highS)
  const parsed = parseDerSignature(der)
  assert.equal(parsed.r, r)
  assert.equal(parsed.s, highS)
  assert.equal(normalizeLowS(highS), SECP256K1_N - highS)
  assert.ok(normalizeLowS(highS) <= SECP256K1_HALF_N)

  // Malformed DER cases fail closed.
  assert.throws(() => parseDerSignature(new Uint8Array([0x31, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01])), KmsSignerError)
  assert.throws(() => parseDerSignature(new Uint8Array([0x30, 0x04, 0x02, 0x01, 0x01])), KmsSignerError)
  assert.throws(() => parseDerSignature(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x01])), KmsSignerError)
  assert.throws(() => normalizeLowS(0n), KmsSignerError)
  assert.throws(() => normalizeLowS(SECP256K1_N), KmsSignerError)
})

test("AwsKmsSigner, GcpKmsSigner, VaultTransitSigner, TurnkeySigner sign messages, typedData, txs, and webhooks", async () => {
  const aws = AwsKmsSigner({
    address: TEST_ACCT.address,
    keyId: "arn:aws:kms:us-east-1:123:key/abc",
    signDigest: ({ digest }) => rawSignToDer(digest, true), // force high-S to test normalization
  })
  const gcp = GcpKmsSigner({
    address: TEST_ACCT.address,
    keyVersionName: "projects/p/locations/global/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1",
    signDigest: ({ sha256 }) => rawSignToDer(sha256, false),
  })
  const vault = VaultTransitSigner({
    address: TEST_ACCT.address,
    endpoint: "https://vault.internal",
    token: "s.test",
    keyName: "opentrigger",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string; prehashed: boolean }
      assert.equal(body.prehashed, true)
      const digest = new Uint8Array(Buffer.from(body.input, "base64"))
      const der = await rawSignToDer(digest, false)
      return new Response(JSON.stringify({ data: { signature: `vault:v2:${Buffer.from(der).toString("base64")}` } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const turnkey = TurnkeySigner({
    address: TEST_ACCT.address,
    signRawPayload: async (payloadNo0x) => {
      const sig = await TEST_ACCT.sign!({ hash: `0x${payloadNo0x}` as Hex })
      return { r: sig.slice(2, 66), s: sig.slice(66, 130) }
    },
  })

  for (const [name, signer] of [
    ["aws", aws],
    ["gcp", gcp],
    ["vault", vault],
    ["turnkey", turnkey],
  ] as const) {
    const msg = `hello from ${name}`
    const sig = await signer.signMessage({ message: msg })
    const recovered = await recoverMessageAddress({ message: msg, signature: sig })
    assert.equal(recovered.toLowerCase(), TEST_ACCT.address.toLowerCase(), `${name} message signature mismatch`)

    // Typed data signature via viem LocalAccount adapter
    const account = toViemAccount(signer)
    const td = {
      domain: { name: "OpenTrigger", version: "2", chainId: 7794095 },
      types: { Ping: [{ name: "nonce", type: "uint256" }] },
      primaryType: "Ping" as const,
      message: { nonce: 7n },
    }
    const tdSig = await account.signTypedData(td)
    const tdRec = await recoverTypedDataAddress({ ...td, signature: tdSig })
    assert.equal(tdRec.toLowerCase(), TEST_ACCT.address.toLowerCase(), `${name} typed data mismatch`)

    // EIP-1559 transaction signing
    const tx = {
      chainId: 7794095,
      nonce: 3,
      to: "0x000000000000000000000000000000000000dEaD" as Hex,
      value: 1000n,
      gas: 21000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    }
    const signedTx = await account.signTransaction(tx)
    const txRec = await recoverTransactionAddress({ serializedTransaction: signedTx as any })
    assert.equal(txRec.toLowerCase(), TEST_ACCT.address.toLowerCase(), `${name} tx signature mismatch`)

    // Svix v2 webhook compatibility
    const eventId = `0x${"ab".repeat(32)}` as Hex
    const ts = 1_700_000_000
    const body = JSON.stringify({ ok: true, signer: name })
    const whSig = await signWebhook(eventId, ts, body, [signer])
    const verified = await verifyWebhook(
      body,
      {
        [WEBHOOK_HEADERS.signature]: whSig,
        [WEBHOOK_HEADERS.timestamp]: String(ts),
        [WEBHOOK_HEADERS.event]: eventId,
      },
      [TEST_ACCT.address],
      { nowSec: ts + 10 },
    )
    assert.equal(verified.ok, true, `${name} webhook verification failed`)
  }
})

test("KMS signer rejects signature recovering to wrong expected address", async () => {
  const wrongAddress = "0x000000000000000000000000000000000000bEEF" as Hex
  const bad = AwsKmsSigner({
    address: wrongAddress,
    keyId: "wrong",
    signDigest: ({ digest }) => rawSignToDer(digest),
  })
  await assert.rejects(() => bad.signMessage({ message: "check" }), KmsSignerError)
})
