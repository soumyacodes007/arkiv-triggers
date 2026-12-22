# Examples: one app per CROPS pillar

Four small Next.js apps built on the published SDK (`npm install arkiv-triggers`), one for each pillar of
Ethereum's CROPS mandate: censorship resistant, open source, private, secure. They only write rules and
read receipts; the open network of OpenTrigger workers fires the rules, so none of them runs a scheduler.

| Pillar | App | What it shows | Look |
|---|---|---|---|
| Censorship resistant | [keepalive](keepalive) (Canary) | A warrant canary / dead man's switch: the publisher checks in by extending an entity; if they stop, a rule fires publicly. No server to shut down, and anyone can check a canary by its rule key | Monochrome |
| Open source | [trigger-scope](trigger-scope) | A read-only explorer of the open worker network: live workers and versions, a receipt feed, any rule's audit trail, read straight from Arkiv, and how to run your own worker | Green terminal |
| Private | [lease-alarm](lease-alarm) (Private Pager) | Telegram reminders where the chat code is sealed to one worker in the browser; a side-by-side view of what goes on Arkiv and what stays private | Neo-brutalism |
| Secure | [cron-hooks](cron-hooks) | Scheduled webhooks without a cron server, and a receiver that verifies the worker's signature against an allowlist and drops replays | shadcn/ui |

Each app's README says how to run it (`npm install`, then `npm run dev`). They need Node 22; the apps that
write need a wallet (MetaMask, or a testnet session wallet kept in the browser) with a little test GLM from
the [faucet](https://hub.arkiv.network/faucet), and a OpenTrigger worker online.

Shared by all four:
- **Reads straight from Arkiv** in the browser, with an optional read-only relay (`/api/arkiv`) that adds an
  access key on the server (`ARKIV_ACCESS_KEY`, never a `NEXT_PUBLIC_` variable) for when a browser is
  rate-limited. The relay refuses anything but read methods.
- **Live updates** over one WebSocket with the SDK's `watch()`, and a live/reconnecting indicator.
- Loading, empty and error states in plain language, phone layouts, and keyboard and screen-reader support.

All four pass `tsc --noEmit`, `eslint` and `next build`. They have not been run against the live network in
a browser yet.

[SDK-NOTES.md](SDK-NOTES.md) is the short API reference they were built from.
