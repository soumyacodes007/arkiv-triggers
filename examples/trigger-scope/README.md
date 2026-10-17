# Trigger Scope

A read-only, public explorer for the [Arkiv Triggers](https://github.com/soumyacodes007/arkiv-triggers)
network. It shows which workers are online, follows the receipts they write, and audits any rule by its key.

It is the open-source pillar of the CROPS set (censorship resistant, open source, private, secure):

- **Open source.** The SDK, the worker and the CLI are MIT. Anyone can run a worker with `npx arkiv-triggers`.
- **Verifiable.** There is no backend. This page reads Arkiv directly in your browser, and every receipt's
  worker is the receipt entity's creator as recorded by Arkiv itself. Each worker and creator links to the
  explorer so you can check who fired what.
- **No wallet, no secrets.** It only reads. It holds no API key and no private key, and it uses Arkiv's
  free anonymous read quota.

Network: Arkiv Tiramisu testnet (chain id 7738577). Explorer: https://tiramisu.explorer.arkiv.network

## What it shows

- **[ WORKERS ]** Every worker's address (linked to the explorer), online or offline, mode (`any` or `own`),
  last block, supported actions, the version string it runs (for example `arkiv-triggers/0.1.0`), and whether
  its operator link is verified. Refreshed every 30 s, with heartbeats streamed over a WebSocket between refreshes.
- **[ LIVE FEED ]** Paste a rule creator's wallet to follow it. You get a snapshot of its receipts, then
  live updates. Each line shows time, status, action, rule key, result (HTTP code, latency or error) and the
  worker. The socket status reads `live` or `reconnecting`.
- **[ AUDIT ]** Paste a rule key to see the rule as a sentence (for example
  `When 0xab12…ef01 expires → webhook`), its status, deadline, live claims, and a timeline of
  created → claimed → fired. A VERIFY box explains what was read and links every worker and creator.
- **[ RUN YOUR OWN WORKER ]** The commands to make a worker wallet and run a worker, and what it needs.

## SDK calls used

All calls are in client components (`'use client'`). The client is created inside `useEffect` or an event
handler, never at module top level.

| Call | Where | Purpose |
|---|---|---|
| `createTriggers({ publicClient, app })` | `src/lib/arkiv.ts` | Read-only client. No wallet. |
| `DEFAULT_RPC_URL` | `src/lib/arkiv.ts` | Tiramisu RPC URL. |
| `t.listWorkers()` | WorkersPanel | Workers, refreshed every 30 s. |
| `t.watch({ minIntervalMs, onHeartbeat, onError })` | WorkersPanel | Worker liveness over WebSocket. |
| `t.listReceipts({ creator })` | LiveFeed | Snapshot of receipts for a creator. |
| `t.watch({ creator, onReceipt, onStatus, minIntervalMs })` | LiveFeed | Live receipts and socket status. |
| `t.clock()` | LiveFeed, AuditPanel | Block clock, used to turn blocks into times. |
| `t.getRule(key)` | AuditPanel | Rule, status, deadline, claims and receipts. |
| `toDate(block, clock)` | `src/lib/format.ts` | Block to local time (exported, synchronous). |

Block numbers, deadlines and expiries are `bigint`. They are converted to strings before they reach React
state or keys, so nothing fails in `JSON.stringify`.

## Run it

Requires Node 20 or newer.

```bash
npm install
npm run dev      # then open http://localhost:3000
```

Build and type check:

```bash
npx tsc --noEmit
npm run build
```

Reads use Arkiv's anonymous quota. If the quota is hit, the page shows a rate-limit message. The workers
panel retries on its 30 s refresh, and the audit view offers a RETRY button. The live feed keeps its socket
and shows `reconnecting` until the connection is back. No key is needed.

## Run your own worker

A worker is the open-source half of the network. It needs only its own wallet, funded with test GLM.
It never needs your main wallet.

```bash
npx arkiv-triggers new-key                 # prints WORKER_KEY=0x… for a fresh wallet
# fund the printed address: https://hub.arkiv.network/faucet
WORKER_KEY=0x… npx arkiv-triggers          # runs the worker
```

- Code: https://github.com/soumyacodes007/arkiv-triggers
- Package: https://www.npmjs.com/package/arkiv-triggers

Any worker can fire any public rule. Running one adds capacity and removes a single point of control.

## Layout

```
src/
  app/        layout (VT323 font), page, globals.css (CRT theme)
  components/ WorkersPanel, LiveFeed, AuditPanel, RunWorkerPanel, Box
  lib/        arkiv.ts (client), format.ts (helpers), audit.ts (pure timeline builder)
```

## Safety

- Nothing on this page is a secret. Do not put API keys or private keys in this repo or in `NEXT_PUBLIC_*`.
- Worker keys belong in the worker's environment only, never in a rule, a page or a commit.
