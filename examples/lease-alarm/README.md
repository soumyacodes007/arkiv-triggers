# Private Pager

Personal reminders sent to your Telegram, built on [`arkiv-triggers`](https://www.npmjs.com/package/arkiv-triggers)
on Arkiv Tiramisu. This is the **Private** pillar of Ethereum's CROPS (censorship resistant, open source,
private, secure) applied to reminders: the schedule is public and verifiable, and nothing personal is.

## Features

- **Wallet, two ways.** Use MetaMask, or a session wallet: a throwaway testnet key made in your browser, with its
  address (copy), its GLM balance, a "Get test GLM" link to the faucet, and a "Forget" button that deletes the key.
- **Telegram linking.** Open the bot, tap Start, paste the chat code. It is sealed in your browser to one worker's
  key. Only the sealed blob and the last 4 digits are kept here.
- **Reminders by timer or by date.** A timer (2 min, 10 min or 1 day, optionally with an early reminder), or a date
  and time. A reminder is a rule on Arkiv with `action: 'telegram'`, a generic message and the sealed chat.
- **My reminders.** Filters (Upcoming, Sent, Failed, All), a live countdown, a live connection indicator, and a
  toast when a reminder fires. Each card has a **Details** view with the audit trail from Arkiv: created, set to fire,
  claimed by a worker, and each receipt with its Telegram message ID. **Delete** asks for confirmation first.
- **Honest errors.** Plain-language messages for a cancelled wallet, no GLM, rate limiting, an unreachable RPC,
  and no Telegram worker online. Disabled buttons say why they are disabled.
- **What is public vs private.** The panel next to the form lists the exact public rule fields beside what stays private.

## Privacy model

- Rules are public entities. Anyone can read a rule's name, trigger, action, message, sealed chat blob and worker.
- So nothing personal goes into a rule: the name is random, the message is generic, and the chat code is sealed.
- The sealed chat opens only with the private key of the worker it names (`sealForWorker`). The bot token lives only
  on the worker, never in this app.
- The label you type for a reminder is kept in this browser's local storage and never leaves it.
- Timers are public entities too, so their lifetime is visible. Privacy comes from sealing, not from hiding.

## The read relay

Reads go **directly** to `https://rpc.tiramisu.db-chain.testnet.arkiv.network` first. Only when Arkiv rate-limits
this browser (HTTP 429) does the read go through the app's own relay at `/api/arkiv`. It is a Next.js route handler
(`src/app/api/arkiv/route.ts`) that:

- accepts `POST` only, with a single JSON-RPC request or a batch of up to 20;
- allows only `arkiv_query`, `arkiv_getBlockTiming`, `eth_blockNumber`, `eth_chainId`, `eth_getBalance`,
  `eth_getLogs`, `eth_getBlockByNumber`, `eth_getTransactionReceipt` and `eth_call`. Anything else gets **403**;
- adds the access key from the server environment variable `ARKIV_ACCESS_KEY` as an `X-API-KEY` header;
- returns **503** if `ARKIV_ACCESS_KEY` is not set. Direct reads still work without it.

`ARKIV_ACCESS_KEY` is server-only. Never prefix it with `NEXT_PUBLIC_`, and never commit it. Copy `.env.example` to
`.env.local` (git-ignored) and set the value there. The browser never sees the key.

## The session wallet

The session wallet is a key from `generatePrivateKey()` kept in `localStorage`, so it survives a reload. It exists for
convenience on the testnet. Anything in `localStorage` is readable by any script on this origin, so **never fund it with
real value**. "Forget this wallet" deletes the key from the browser, and any GLM in it is then out of reach.

## SDK and client calls used

From `arkiv-triggers@0.1.0` (pinned exactly):

- `createTriggers({ publicClient, wallet, app })`: read-only in the browser, and with the wallet to write.
- `t.listWorkers()`: finds an online worker with `telegram` in `actions` and a `sealKey`.
- `sealForWorker(code, worker.sealKey)`: seals the chat code in the browser.
- `t.clock()` once, then countdowns are computed locally. `t.toBlock(date)` for date reminders.
- `t.createRule({ trigger: { on: 'block', fireAt } })` or `{ on: 'expire', target, offset }`, with `action: 'telegram'`,
  `chat`, `worker`, `message`, `retries` and `app`.
- `t.listRules({ creator, app })`: the wallet's rules with status, deadline and receipts.
- `t.getRule(key)`: the audit trail (rule, claims, receipts) for the details view.
- `t.deleteRule(key)`: deletes a reminder, after confirmation.
- `t.watch({ creator, onReceipt, onRule, onStatus, minIntervalMs: 8000 })`: live updates and the connection indicator.
  The returned stop function runs on cleanup.

From `@arkiv-network/sdk@0.8.1` and `viem@2.57.4`: `createWalletClient`, `createPublicClient`, `ExpirationTime`, `str`,
`tiramisu`, `fallback`, `http`, `custom`, `generatePrivateKey`, `privateKeyToAccount`, `formatEther`, and
`publicClient.getBalance` for the balance. The timer mode writes a short-lived entity with `wallet.createEntity`, then
waits until a read sees it before creating the rule.

## Run it

You need:

- A browser wallet (MetaMask), or nothing at all: the session wallet needs no extension.
- Some test GLM on Arkiv Tiramisu for the wallet you use. Get it from https://hub.arkiv.network/faucet.
- A Telegram account, to talk to the bot https://t.me/arku678_bot.
- A OpenTrigger worker online that can send Telegram messages. The app says so clearly if none is online.

```bash
npm install
cp .env.example .env.local   # optional: add ARKIV_ACCESS_KEY for the relay
npm run dev
```

Open http://localhost:3000, pick a wallet in step 00, link Telegram in step 01, then arm a reminder in step 02.

## Checks

```bash
npx tsc --noEmit
npx eslint src
npm run build
```

## Stack

Next.js (App Router) with TypeScript and Tailwind CSS v4. Space Grotesk via `next/font/google`. A neo-brutalist theme:
hard borders, hard shadows, no radius, and buttons that move when pressed. All Arkiv and wallet code runs in client
components, except the relay route, which runs on the server.
