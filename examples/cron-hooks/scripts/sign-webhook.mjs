#!/usr/bin/env node
// Local test for the receiver at /api/hook. It signs a body with a throwaway key the way a worker does,
// then sends the cases a receiver must handle: valid, replayed, tampered, unsigned and untrusted.
//
//   node scripts/sign-webhook.mjs                         print the trusted address and curl commands
//   node scripts/sign-webhook.mjs http://localhost:3000/api/hook   send the cases and print the results
//
// Setup, once: create a throwaway test key and keep it in your shell only (never in a file in this repo):
//   export WORKER_KEY=0x...        (64 hex characters; make one with: node -e "import(\"viem/accounts\").then(m => console.log(m.generatePrivateKey()))")
// Then: 1) run this script to print its address, put it in TRUSTED_WORKERS in .env.local and restart the dev server,
// 2) run it again with the receiver URL. Never use a key that holds real funds for this.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"

const target = process.argv[2]
const workerKey = process.env.WORKER_KEY
if (!workerKey || !/^0x[0-9a-fA-F]{64}$/.test(workerKey)) {
  console.error("Set WORKER_KEY to a throwaway test key (0x + 64 hex characters). See the comment at the top of this file.")
  process.exit(2)
}
const worker = privateKeyToAccount(workerKey)
// A second key the receiver does not trust, to show that a valid signature from a stranger is refused.
const stranger = privateKeyToAccount(generatePrivateKey())

/** The same shape a worker sends (see WebhookBody in arkiv-triggers). */
function body(event) {
  return JSON.stringify({
    event,
    rule: `0x${"ab".repeat(32)}`,
    ruleName: "local test job",
    trigger: "block",
    deadline: "1000",
    firedAt: "1001",
    message: "local test job fired at block 1001",
    worker: worker.address,
  })
}

const event = `local-${Date.now()}`
const raw = body(event)
const signed = await worker.signMessage({ message: raw })
const strangerSigned = await stranger.signMessage({ message: raw })
const tampered = raw.replace("local test job", "changed after signing")

const cases = [
  { name: "valid, signed by a trusted worker", body: raw, sig: signed, expect: 200 },
  { name: "same delivery again (replay)", body: raw, sig: signed, expect: 200, note: "duplicate: true, nothing acted on" },
  { name: "body changed after signing", body: tampered, sig: signed, expect: 401 },
  { name: "no signature header", body: raw, sig: null, expect: 401 },
  { name: "signed by an untrusted key", body: raw, sig: strangerSigned, expect: 401 },
]

if (!target) {
  console.log("Trusted worker address (put this in TRUSTED_WORKERS in .env.local, then restart the dev server):")
  console.log(`  ${worker.address}`)
  console.log("")
  console.log("Send the cases yourself with these commands:")
  console.log(`  curl -i -X POST $URL -H 'content-type: application/json' -H 'x-trg-sig: ${signed}' -H 'x-trg-event: ${event}' --data '${raw}'`)
  console.log(`  curl -i -X POST $URL -H 'content-type: application/json' --data '${raw}'   # unsigned, expect 401`)
  console.log("")
  console.log("Or run: node scripts/sign-webhook.mjs http://localhost:3000/api/hook")
  process.exit(0)
}

let failures = 0
for (const c of cases) {
  const headers = { "content-type": "application/json", "x-trg-event": event }
  if (c.sig) headers["x-trg-sig"] = c.sig
  const res = await fetch(target, { method: "POST", headers, body: c.body })
  const text = await res.text()
  const ok = res.status === c.expect
  if (!ok) failures++
  console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}`)
  console.log(`      expected ${c.expect}, got ${res.status} ${text.slice(0, 160)}${c.note ? `  (${c.note})` : ""}`)
}
console.log("")
console.log(failures === 0 ? "All receiver checks passed." : `${failures} check(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
