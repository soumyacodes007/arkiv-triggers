# Canary

A warrant canary on Arkiv. A publisher (a journalist, a project, an operator) checks in on a schedule. If they
stop checking in, because they were silenced or coerced, the canary lapses and a rule fires publicly. The rule
lives on Arkiv, and any worker in the open network can fire it, so no single server can be shut down to stop it.

Part of the censorship-resistance pillar of Ethereum's CROPS goals (censorship resistant, open source, private,
secure): the statement, the deadline and the proof of lapse are all on a public chain, and anyone can check them.

## What it does

- **Connect a wallet.** Any injected wallet (MetaMask). The app switches it to Arkiv Tiramisu.
- **Create a canary.** You write a public statement ("As of today we have received no secret orders"), pick a
  check-in period (3 minutes for a demo, then 1, 7 or 30 days) and choose what happens on a lapse:
  - **Receipt** (the default): the rule writes a receipt entity. The receipt is the public signal.
  - **Webhook** (optional): also POST a signed notice to an https URL you choose, such as a newsroom endpoint.
- **Check in.** Renewing sets the canary's expiry to the chosen period from now. The time left is shown big,
  in hours, minutes and seconds, with the block number it lapses at.
- **Your canaries.** Each one is ALIVE (checked in, rule armed), LAPSED (the canary is gone but no worker has fired
  yet), DEAD (fired; shows the fire block and the worker, linked to the explorer) or FAILED. The list updates live.
- **Check any canary.** Paste a rule key to see its state. No wallet needed, so anyone can check, not just the owner.

## Design notes

- **Check-in is owner-only.** The canary is created without `permissionlessExtension`. If it were set, anyone
  holding the entity key could extend a silenced publisher's canary anonymously, and a coercer could keep it alive.
- **Everything is public.** Statements, rules and receipts are readable by anyone. Do not put anything secret in a
  statement, a rule name or a webhook URL.
- **No server to switch off.** The app is static; the state is on Arkiv. Workers are open source, and anyone can run one.

## Arkiv SDK calls used

Package versions are pinned: `arkiv-triggers@0.1.0`, `@arkiv-network/sdk@0.8.1`, `viem@2.57.4`.

| Call | Where | Purpose |
|---|---|---|
| `createPublicClient`, `createWalletClient` | `src/lib/arkiv.ts` | Chain clients (read anonymously; write through the wallet) |
| `wallet.createEntity` | `createCanary` | The canary entity; the statement is its payload |
| `ExpirationTime.fromMinutes` / `fromDays` | `PERIODS` | Check-in periods |
| `wallet.extendEntity({ entityKey, expires })` | `checkInCanary` | Check-in: `expires` is a new expiry from now |
| `t.createRule` (`trigger: { on: 'expire', target }`) | `createCanary` | The rule that fires when the canary lapses |
| `t.listRules({ creator, app })` | `Canary.tsx` | The owner's canaries with status and deadline |
| `t.watch({ creator, onReceipt, onRule, minIntervalMs: 8000 })` | `Canary.tsx` | Live updates; stopped in the effect cleanup |
| `t.clock()` | `Canary.tsx` | Current block; then +1 every 2 s locally, re-synced every 30 s |
| `t.getRule(key)` | `PublicCheck.tsx` | Public status of any rule |
| `toDate` (from `arkiv-triggers`) | `lib/arkiv.ts` | Block to date, using the chain clock |

All SDK use is in client components. Block numbers are `bigint`; they are converted to strings before they go into
state or React keys.

## Run it

You need a wallet with test GLM (get some at https://hub.arkiv.network/faucet) and a Triggers worker that is
online. A rule is only fired by a worker, so a canary has no effect without one.

```bash
npm install
npm run dev        # then open http://localhost:3000
```

Check the build and the types:

```bash
npx tsc --noEmit
npm run build
```

No API key is needed. The app reads through Arkiv's anonymous quota. Do not add a key to client code.

## Limits

- Testnet only (Arkiv Tiramisu). Its contracts and workers may change.
- A canary's proof is a receipt written by a worker. The lapse is public and verifiable, but who runs the workers
  is open: a canary is only as timely as the workers that fire it.
- The "time left" countdown is an estimate from the block clock (about 2 seconds per block).
- Canary statements are the publisher's words, not a legal instrument. Read the local rules before relying on one.

## Known limit

A rule entity cleans itself up 7 days after the deadline it was created with. Each check-in moves the
canary's expiry (and so the rule's deadline) forward, but not the rule entity's own lifetime, so a canary
kept alive for more than about a week past its first deadline outlives its rule. A production canary
should also extend the rule entity on each check-in (the owner can, with `wallet.extendEntity`), or
re-arm with a fresh rule.
