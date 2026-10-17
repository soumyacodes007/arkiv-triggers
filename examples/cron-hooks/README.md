# Cron Hooks

Scheduled, signed webhooks with no cron server. You pick a date and time, and a public
[arkiv-triggers](https://github.com/soumyacodes007/arkiv-triggers) worker calls your URL then, signs the
request with its wallet key, and writes a receipt to Arkiv that anyone can audit.

This is the **Secure** example of the CROPS properties (censorship resistant, open source, private, secure).
The focus is the receiver: how a webhook proves who sent it, how replays are refused, and why nothing secret
belongs in a public rule.

## What it does

- **Connect a wallet** (MetaMask or any injected wallet). The app switches it to Arkiv Tiramisu testnet.
- **Schedule a job**: a name, an https webhook URL, a message (with `{rule}` and `{time}` chips), and a
  date-time with quick presets. The date becomes a block, and the wallet signs one rule on Arkiv.
- **Jobs table**: scheduled time, status, last HTTP result and latency from the worker's receipt, live
  updates, and delete.
- **Security section**: who signs, trusted workers with copy buttons, a live URL checker, and a
  "Test the verifier" button that sends an unsigned request to the receiver and shows the 401.
- **Receiver**: `src/app/api/hook/route.ts` verifies every delivery before it acts.

## The SDK calls used

From `arkiv-triggers@0.1.0`:

| Call | Where | Why |
|---|---|---|
| `createTriggers({ publicClient, app })` | `src/lib/arkiv.ts` | Read-only client, anonymous quota, no key |
| `createTriggers({ wallet, publicClient, app })` | `src/lib/arkiv.ts` | Writes for the connected wallet |
| `t.toBlock(date)` | schedule dialog | Date to the block the worker waits for |
| `t.createRule({ trigger: { on: 'block', fireAt }, action: 'webhook', url, message, name, worker, retries })` | schedule dialog | One rule on Arkiv |
| `validateRule(input)` | schedule dialog, checks | Readable errors before the wallet is asked |
| `ruleWarnings(input)` | `checkRule` | Warns when a URL looks like it carries a secret |
| `t.listRules({ creator, app })` | jobs table | This wallet's jobs |
| `t.clock()` + `toDate(block, clock)` | jobs table | Block to wall-clock time |
| `t.watch({ creator, onReceipt, onRule, onStatus, minIntervalMs: 8000 })` | jobs table | Live updates; stopped in the effect cleanup |
| `t.deleteRule(key)` | jobs table | Delete a job |
| `t.listWorkers()` | security section | Workers to trust, with their addresses |
| `verifyWebhook(raw, signature, trusted)` | receiver route | The signature check |
| `WEBHOOK_HEADERS` | receiver route | Header names (`x-trg-sig`, `x-trg-event`) |

## How to run

```bash
npm install
cp .env.example .env.local      # then fill in TRUSTED_WORKERS (see below)
npm run dev                     # http://localhost:3000
```

Get testnet GLM from https://hub.arkiv.network/faucet to pay for rules.

Build and type-check:

```bash
npx tsc --noEmit
npm run build
```

### Point a job at the receiver

1. Deploy the app (or put a tunnel in front of your dev server). A public worker only calls public https
   hosts, so a localhost URL will not receive scheduled calls from a public worker.
2. Copy the receiver URL shown in the Security section, for example `https://your-host/api/hook`.
3. Schedule a job with that URL.
4. The receiver accepts the call only if it is signed by a worker listed in `TRUSTED_WORKERS`.

## How the receiver verifies signatures

`src/app/api/hook/route.ts` runs these steps in order:

1. **Read the raw body** with `await req.text()`. The worker signs those exact bytes, so the body is not
   re-serialised before the check.
2. **Verify.** `verifyWebhook(raw, req.headers.get('x-trg-sig'), trustedWorkers)` recovers the signer address
   from the EIP-191 signature and checks it against `TRUSTED_WORKERS`. A missing signature, a malformed one or
   a signer that is not trusted gets `401`. If `TRUSTED_WORKERS` is empty, every request is refused.
3. **Parse only after verification.** `JSON.parse` runs on the signed bytes only.
4. **Replay protection.** The body's `event` field is the de-duplication key. A delivery already seen gets
   `200` with `duplicate: true` and nothing else happens. The `x-trg-event` header is checked to match the
   body, but it is not used as the key, because headers are not covered by the signature.
5. **Act.** This example logs the verified body. Your handler goes here.

Limits of this example, deliberately kept simple:

- The replay set is in memory. It is lost on restart and not shared between server instances. A real
  receiver keeps it in a database with an expiry.
- There is no age check. The body carries block numbers, not timestamps, so an age check needs a clock
  mapping. Check that yourself if you need it.

## Configuration

| Name | Where | Meaning |
|---|---|---|
| `TRUSTED_WORKERS` | server env (`.env.local`) | Comma-separated worker addresses. Never a secret, but keep it to the workers you trust. |

No API keys are used anywhere. There are no `NEXT_PUBLIC_` variables, and no private keys: the wallet signs in
the browser and the receiver only checks public addresses.

## Security notes

- Rules are public. Never put a secret, a token or personal data in a webhook URL, message or name. The URL
  checker in the app warns about the common cases, but it is not a guarantee.
- The receiver checks the signer, not the URL. Anyone can send a request to `/api/hook`. Only a body signed
  by a trusted worker is acted on.
- Each delivery leaves a signed receipt on Arkiv (status, HTTP code, latency, signing worker). Deleting a job
  hides it from queries, but its history stays in the transaction data.

## Stack

Next.js (App Router), TypeScript, Tailwind CSS, shadcn/ui (zinc theme, light and dark), viem 2.57.4,
`@arkiv-network/sdk` 0.8.1, `arkiv-triggers` 0.1.0.
