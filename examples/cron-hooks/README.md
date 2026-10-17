# Cron Hooks

Scheduled, signed webhooks with no cron server. You pick a date and time. A public
[arkiv-triggers](https://github.com/soumyacodes007/arkiv-triggers) worker calls your URL then, signs the
request with its wallet key, and writes a receipt to Arkiv that anyone can audit.

This is the **Secure** example of the CROPS properties (censorship resistant, open source, private, secure).
The focus is the receiver: how a webhook proves who sent it, how replays are refused, why nothing secret
belongs in a public rule, and how every delivery leaves evidence on a public chain.

## What it does

- **Wallet**: connect MetaMask, or create a **session wallet** (a throwaway test key kept in this browser)
  for trying the app without a wallet extension. The app switches to Arkiv Tiramisu testnet either way.
  The session wallet shows its address (copy), GLM balance, a faucet link, and a "forget key" action.
- **Jobs**: a name, an https webhook URL, a message (with `{rule}` and `{time}` chips), and a date-time
  with presets. The date becomes a block, and the wallet signs one rule on Arkiv. Filter tabs for
  scheduled, delivered and failed jobs. Each job opens a detail sheet with its audit trail: created,
  claimed by a worker, delivered (HTTP code, latency, attempts, the signing worker, linked to the explorer).
  "Duplicate job" pre-fills a new one. Delete asks first.
- **Deliveries**: every signed receipt for your jobs, newest first.
- **Live**: one live feed (`watch`) updates every tab. A toast reports each delivery as it happens.
- **Security**: who signs, trusted workers with copy buttons, a live URL checker, a receiver URL, and a
  "Test the verifier" button that sends an unsigned request and shows the 401.
- **Receiver**: `src/app/api/hook/route.ts` verifies every delivery before it acts.

## The SDK calls used

From `arkiv-triggers@0.1.0`:

| Call | Where | Why |
|---|---|---|
| `createTriggers({ publicClient, app })` | `src/lib/arkiv.ts` | Read-only client |
| `createTriggers({ wallet, publicClient, app })` | `src/lib/arkiv.ts` | Writes for MetaMask or the session key |
| `t.toBlock(date)` | schedule dialog | Date to the block the worker waits for |
| `t.createRule({ trigger: { on: 'block', fireAt }, action: 'webhook', url, message, name, worker, retries })` | schedule dialog, duplicate | One rule on Arkiv |
| `validateRule(input)`, `ruleWarnings(input)` | `checkRule` | Readable errors, and warnings for URLs that look like they hold a secret |
| `t.listRules({ creator, app })` | jobs panel | This wallet's jobs |
| `t.getRule(key)` | job detail sheet | Audit trail: rule, claims, receipts |
| `t.listReceipts({ creator })` | deliveries log | Newest first |
| `t.clock()` + `toDate(block, clock)` | jobs, deliveries, detail | Blocks to wall-clock time |
| `t.watch({ creator, onReceipt, onRule, onStatus, onError, minIntervalMs: 8000 })` | wallet provider | One live feed, stopped on cleanup |
| `t.deleteRule(key)` | jobs panel | Delete a job |
| `t.listWorkers()` | security section | Workers to trust, with their addresses |
| `verifyWebhook(raw, signature, trusted)`, `WEBHOOK_HEADERS` | receiver route | The signature check |

Client libraries: `createPublicClient`, `createWalletClient` from `@arkiv-network/sdk`; `fallback`, `http`,
`custom`, `formatEther` from `viem`; `generatePrivateKey`, `privateKeyToAccount` from `viem/accounts`.

## How to run

```bash
npm install
cp .env.example .env.local      # then fill in the values (see Configuration)
npm run dev                     # http://localhost:3000
```

Get testnet GLM from https://hub.arkiv.network/faucet to pay for transactions. Reading jobs needs no GLM.

Checks:

```bash
npx tsc --noEmit
npx eslint src
npm run build
```

## Reads: direct first, relay second

The browser reads Arkiv directly, on the anonymous quota. The client is built with viem's `fallback`:
direct first, then `/api/arkiv` on the same origin. The relay is only used when the direct call fails, for
example when Arkiv rate-limits the browser. Writes always go straight to Arkiv from the wallet.

The relay (`src/app/api/arkiv/route.ts`) is read-only by design:

- `POST` only, JSON-RPC, a single call or a batch of at most 20.
- Only these methods are forwarded: `arkiv_query`, `arkiv_getBlockTiming`, `eth_blockNumber`, `eth_chainId`,
  `eth_getBalance`, `eth_getLogs`, `eth_getBlockByNumber`, `eth_getTransactionReceipt`, `eth_call`.
  Any other method gets `403`, and one refused call refuses the whole batch before anything is sent.
- It adds `X-API-KEY` from `ARKIV_ACCESS_KEY` on the server. The key is never sent to the browser. If the
  variable is unset the relay returns `503`, and the direct path still works.

## Test the receiver with a locally signed body

`scripts/sign-webhook.mjs` signs a body the way a worker does, then checks the receiver with five cases:
valid, replayed, body changed after signing, no signature, and signed by a key the receiver does not trust.

1. Make a throwaway test key and keep it in your shell only, never in a file in this repo:

   ```bash
   export WORKER_KEY=0x...   # 64 hex characters, e.g. from: node -e "import('viem/accounts').then(m => console.log(m.generatePrivateKey()))"
   ```

2. Print the address for that key:

   ```bash
   node scripts/sign-webhook.mjs
   ```

3. Put the printed address in `.env.local` as `TRUSTED_WORKERS=0x...`, then restart `npm run dev`.

4. Run the cases against the receiver:

   ```bash
   node scripts/sign-webhook.mjs http://localhost:3000/api/hook
   ```

   Expected: `200`, `200` (duplicate), `401`, `401`, `401`. The script exits non-zero if any case differs.

Nothing in this test touches Arkiv or a public worker. It only signs and posts to the URL you give it.

## Point a job at the receiver

1. Deploy the app, or put a tunnel in front of your dev server. A public worker only calls public https hosts,
   so a localhost URL will not receive scheduled calls from a public worker.
2. Copy the receiver URL from the Security tab, for example `https://your-host/api/hook`.
3. Schedule a job with that URL.
4. The receiver accepts the call only if it is signed by a worker listed in `TRUSTED_WORKERS`.

## How the receiver verifies signatures

`src/app/api/hook/route.ts` runs these steps in order:

1. **Read the raw body** with `await req.text()`. The worker signs those exact bytes, so the body is not
   re-serialised before the check. Bodies over 16 KB get `413`.
2. **Verify.** `verifyWebhook(raw, req.headers.get('x-trg-sig'), trustedWorkers)` recovers the signer address
   from the EIP-191 signature and checks it against `TRUSTED_WORKERS`. A missing, malformed or untrusted
   signature gets `401`. If `TRUSTED_WORKERS` is empty, every request is refused.
3. **Parse only after verification.** `JSON.parse` runs on the signed bytes only.
4. **Replay protection.** The body's `event` field is the de-duplication key. A delivery already seen gets
   `200` with `duplicate: true` and nothing else happens. The `x-trg-event` header must match the body, but it
   is not the key, because headers are not covered by the signature.
5. **Act.** This example logs the verified body. Your handler goes here.

Limits of this example, kept simple on purpose:

- The replay set is in memory. It is lost on restart and not shared between server instances. A real
  receiver keeps it in a database with an expiry.
- There is no age check. The body carries block numbers, not timestamps, so an age check needs a clock
  mapping. Add that yourself if you need it.

## Configuration

Copy `.env.example` to `.env.local`. Never commit real values, and never prefix these with `NEXT_PUBLIC_`.

| Name | Where | Meaning |
|---|---|---|
| `TRUSTED_WORKERS` | server env | Comma-separated worker addresses the receiver accepts. Empty refuses everything. |
| `ARKIV_ACCESS_KEY` | server env, optional | Arkiv access key used only by the read relay. Empty disables the relay. |
| `WORKER_KEY` | your shell, only for `scripts/sign-webhook.mjs` | A throwaway test key for local receiver tests. |

The browser never receives a key. The session wallet key lives in this browser's localStorage, is for testnet
only, and anyone with access to the browser can read it. The app says so where the key is shown.

## Security notes

- Rules are public. Never put a secret, a token or personal data in a webhook URL, message or name. The URL
  checker warns about the common cases, but it is not a guarantee.
- The receiver checks the signer, not the URL. Anyone can send a request to `/api/hook`. Only a body signed by
  a trusted worker is acted on.
- Each delivery leaves a signed receipt on Arkiv (status, HTTP code, latency, attempts, signing worker).
  Deleting a job hides it from queries, but its history stays in the transaction data.
- Writes are queued per wallet, one at a time, because parallel writes from one wallet collide on nonces.

## Accessibility and layout

Works down to 375 px wide: tables scroll inside their card, the header wraps, and dialogs and sheets go
full width on small screens. Light and dark themes come from the shadcn zinc tokens. Icon buttons have
labels, status changes are announced politely, and focus is always visible.

## Stack

Next.js (App Router), TypeScript, Tailwind CSS, shadcn/ui (zinc theme), viem 2.57.4, `@arkiv-network/sdk`
0.8.1, `arkiv-triggers` 0.1.0.
