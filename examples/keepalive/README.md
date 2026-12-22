# Canary

A warrant canary on Arkiv. A publisher (a journalist, a project, an operator) checks in on a schedule. If they stop
checking in, because they were silenced or coerced, the canary lapses and a rule fires publicly. The rule lives on
Arkiv, and any worker in the open network can fire it, so no single server can be switched off to stop it.

Part of the censorship-resistance pillar of Ethereum's CROPS goals (censorship resistant, open source, private,
secure): the statement, the deadline and the proof of lapse are on a public chain, and anyone can check them.

## What it does

- **Sign in two ways.** MetaMask (every action asks you to confirm), or a **session wallet**: a throwaway testnet key
  generated in this browser. The session wallet shows its address (copy), its GLM balance, a faucet link, and a
  "forget key" button that asks you to confirm first.
- **Create a canary.** Write a public statement, pick a check-in period (3 minutes for a demo, then 1, 7 or 30 days),
  and choose what happens on a lapse:
  - **Receipt** (default): the rule writes a signed receipt entity on Arkiv. This is the public signal.
  - **Webhook** (optional): also POSTs a signed notice to an https URL you choose.
- **Check in.** Sets the canary's expiry to the chosen period from now. The time left is shown big (days, hours,
  minutes, seconds) with the block it lapses at. One transaction renews the canary and its rule (see below).
- **Your canaries.** Each is ALIVE, LAPSED (expired, no worker has fired yet), DEAD (fired; shows the fire block, the
  time and the worker, linked to the explorer) or FAILED (every fire attempt failed, with the reason). The list
  updates live, with a LIVE / RECONNECTING indicator.
- **Share.** Each canary has a public page at `/c/<rule key>` and a copy-link button. The page needs no wallet and
  updates live.
- **Retire.** Deletes the rule, so it can never fire, and deletes the canary. Retiring asks for a second click, and
  says plainly that the deletions are public transactions: anyone can see that a canary was retired, and when.
- **Check any canary.** Paste a rule key on the home page to see its state. Anyone can do this, not only the owner.

## Design decisions

- **Check-in is owner-only.** Canaries are created without `permissionlessExtension`. If it were set, anyone holding
  the canary key could extend a silenced publisher's canary anonymously, and a coercer could keep it alive.
- **Everything is public.** Statements, rules, receipts and retirements are readable by anyone. Do not put a secret in
  a statement, a rule name or a webhook URL.
- **Nothing to switch off.** The web app is static; state lives on Arkiv. Workers are open source and anyone can run one.
- **Strictly monochrome.** Black, white and grays, one red for errors, square corners, 1 px rules.

## Known limit: a rule outlives its canary (handled)

A rule entity is created to expire 7 days after the deadline it was created with (the SDK's `ruleGraceDays`). A canary
renewed for a long period would therefore outlive its rule, which would then vanish before the canary lapsed. Every
check-in fixes this: it extends the canary **and** the rule, in one `wallet.executeBatch({ extensions: [...] })`
transaction. The rule is extended to the new canary expiry plus 7 days. The rule is only included when it really
needs to move later, because the engine rejects an extension that does not move an expiry later. The check-in
button's explanation says this.

## Read relay (`/api/arkiv`)

Browsers read Arkiv through a viem `fallback`: first the public RPC directly, then this app's relay if that fails.
The relay (`src/app/api/arkiv/route.ts`) is server-side only:

- POST only. Batches of 1 to 20 requests. Bodies up to 64 KB.
- Only read methods are forwarded: `arkiv_query`, `arkiv_getBlockTiming`, `eth_blockNumber`, `eth_chainId`,
  `eth_getBalance`, `eth_getLogs`, `eth_getBlockByNumber`, `eth_getTransactionReceipt`, `eth_call`. Anything else gets 403.
  Writes are never relayed: they go from the wallet straight to the chain.
- It adds `X-API-KEY` from the server environment, `ARKIV_ACCESS_KEY`. If it is unset the relay answers 503. The key
  is never prefixed `NEXT_PUBLIC_` and never reaches a browser. Copy `.env.example` to `.env.local` and set it there.
- A per-address rate limit (120 requests a minute) is applied. It is best effort: each serverless instance keeps its
  own count, and `x-forwarded-for` can be spoofed behind some proxies. It stops casual abuse of the key, not a determined one.

## Arkiv SDK calls used

Pinned: `arkiv-triggers@0.1.0`, `@arkiv-network/sdk@0.8.1`, `viem@2.57.4`.

| Call | Where | Purpose |
|---|---|---|
| `createPublicClient` / `createWalletClient` (SDK), `custom`, `http`, `fallback` (viem) | `src/lib/arkiv.ts` | Read client (direct, then relay); MetaMask and session wallets |
| `privateKeyToAccount`, `generatePrivateKey` (viem) | `src/lib/arkiv.ts` | Session wallet |
| `wallet.createEntity` | `createCanary` | The canary entity; the statement is its payload |
| `ExpirationTime.fromMinutes` / `fromDays` / `fromSeconds` | `PERIODS`, `checkInCanary` | Check-in periods and extension lengths |
| `t.createRule` (`trigger: { on: 'expire', target }`) | `createCanary` | The rule that fires when the canary lapses |
| `wallet.executeBatch({ extensions })` | `checkInCanary` | Check-in: canary and rule extended in one transaction |
| `wallet.executeBatch({ deletes })` | `retireCanary` | Retire: rule (and canary, while alive) deleted in one transaction |
| `t.reader.getEntity(rule)` | `checkInCanary` | Reads the rule's current expiry before deciding whether to extend it |
| `t.listRules({ creator, app })` | `Canary.tsx` | The owner's canaries with status and deadline |
| `t.getRule(key)` | `PublicCheck.tsx`, `CanaryView.tsx` | Public state of any rule |
| `t.watch({ creator, onReceipt, onRule, onStatus, minIntervalMs: 8000 })` | `Canary.tsx` | Live owner updates |
| `t.watch({ rule, onReceipt, onStatus, minIntervalMs: 8000 })` | `CanaryView.tsx` | Live public page |
| `t.clock()` | `useBlockClock.ts` | Current block: synced, then +1 every 2 s; re-synced every 30 s |
| `toDate` (arkiv-triggers) | `lib/arkiv.ts` | Block to date, using the chain clock |
| `DEFAULT_RPC_URL` (arkiv-triggers) | `lib/arkiv.ts` | Direct RPC endpoint |

Everything that touches the chain runs in client components, created lazily inside effects and handlers. Block
numbers are `bigint`; they are converted to strings before they go into state or React keys.

## Not built

- **Check-in history.** A per-canary history would have to be read from Arkiv's event log for extensions, which this
  app does not query. The list shows the current state only.

## Run it

You need a wallet with test GLM (from https://hub.arkiv.network/faucet), or use the session wallet and fund its
address from the faucet. You also need a OpenTrigger worker that is online: a rule is only fired by a worker, so a canary
has no effect without one.

```bash
cp .env.example .env.local   # optional: set ARKIV_ACCESS_KEY on the server to enable the read relay
npm install
npm run dev                  # then open http://localhost:3000
```

Checks:

```bash
npx tsc --noEmit
npx eslint src
npm run build
```

## Limits

- Testnet only (Arkiv Tiramisu). Its contracts and workers may change.
- A session key sits in this browser's localStorage. Anyone with access to this browser profile can read it. Use it
  for testnet only.
- A canary's proof is a receipt written by a worker. The lapse is public and verifiable, but a canary is only as
  timely as the workers that fire it.
- The countdowns are estimates from the block clock (about 2 seconds a block).
- A canary's statement is the publisher's own words, not a legal instrument. Read the local rules before relying on one.
