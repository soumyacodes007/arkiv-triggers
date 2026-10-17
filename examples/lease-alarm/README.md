# Private Pager

Personal reminders sent to your Telegram, built on [`arkiv-triggers`](https://www.npmjs.com/package/arkiv-triggers)
on Arkiv Tiramisu. This is the **Private** pillar of Ethereum's CROPS (censorship resistant, open source,
private, secure) applied to reminders: the schedule is public and verifiable, and nothing personal is.

## What it does

1. **Connect Telegram.** Open the bot, tap Start, paste the chat code it replies with. The code is sealed in
   your browser to one worker's public key. Only the sealed blob and the last 4 digits are kept in this browser.
2. **New reminder.** Pick "when a timer ends" (2 min, 10 min or 1 day, optionally with an early reminder) or
   "at a date and time". The rule is written to Arkiv with `action: 'telegram'`, a generic message and the sealed chat.
3. **My reminders.** Each rule shows its status (active, fired, failed), a countdown to its deadline, and its
   latest receipt. A fired reminder updates live.

The panel "Goes on Arkiv / Never leaves your control" shows the exact public fields next to what stays private.

## Privacy model

- Rules are public entities. Anyone can read a rule's name, trigger, action, message, sealed chat blob and worker.
- So nothing personal goes into a rule: the name is random, the message is generic, and the chat code is sealed.
- The sealed chat opens only with the private key of the worker it names (`sealForWorker`), so the rule names
  that worker. The bot token lives only on the worker.
- The label you type for a reminder is kept in this browser's local storage and never leaves it.
- Timers are public entities too, so their lifetime is visible. Privacy comes from sealing, not from hiding.

## SDK calls used

From `arkiv-triggers@0.1.0`:

- `createTriggers({ publicClient, wallet, app })`: read-only in the browser, and with the wallet to write.
- `t.listWorkers()`: finds an online worker with `telegram` in `actions` and a `sealKey`.
- `sealForWorker(code, worker.sealKey)`: seals the chat code in the browser.
- `t.toBlock(date)` and `t.clock()`: turns a date into a block, and reads the current block once for countdowns.
- `t.createRule({ trigger: { on: 'block', fireAt } })` or `{ on: 'expire', target, offset }`, with `action: 'telegram'`,
  `chat`, `worker`, `message`, `retries`, `app`.
- `t.listRules({ creator, app })`: the wallet's rules with status, deadline and receipts.
- `t.watch({ creator, onReceipt, onRule, minIntervalMs: 8000 })`: live updates; the returned stop function runs on cleanup.

From `@arkiv-network/sdk@0.8.1` and `viem@2.57.4`: `createWalletClient`, `createPublicClient`, `ExpirationTime`,
`str`, `tiramisu`, `custom`, `http`. The timer mode writes a short-lived entity with `wallet.createEntity`.

## Run it

You need:

- A browser wallet (MetaMask) with some test GLM on Arkiv Tiramisu. Get it from https://hub.arkiv.network/faucet.
- A Telegram account, to talk to the bot https://t.me/arku678_bot.
- A Triggers worker online that can send Telegram messages. The app says so clearly if none is online.

```bash
npm install
npm run dev
```

Open http://localhost:3000, connect your wallet, link Telegram, then arm a reminder.

No API keys are needed, and none should be added. Do not put secrets in `NEXT_PUBLIC_*` variables.

## Checks

```bash
npx tsc --noEmit
npm run build
```

## Stack

Next.js (App Router) with TypeScript and Tailwind CSS v4. Space Grotesk via `next/font/google`.
All Arkiv and wallet code runs in client components.
