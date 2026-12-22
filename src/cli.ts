#!/usr/bin/env node
// `npx arkiv-triggers` (or `arkiv-triggers-worker` once installed): runs a worker configured from the
// environment (or a .env file in the current folder). `npx arkiv-triggers new-key` prints a fresh wallet.
//
// Phase 1 env vars:
//   WORKER_KEY (required), WORKER_MODE (any|own), ARKIV_NETWORK (rabdi|tiramisu),
//   WORKER_SEAL_KEY (optional decoupled X25519 key), WORKER_DB_PATH (SQLite path),
//   LOG_FORMAT (json|pretty), ALLOW_PUBLIC_EXTEND (true|false), MAX_EXTEND_DAYS (default 90),
//   MIN_GLM_ALERT (default 0.5), TG_TOKEN, TELEGRAM_INGRESS (polling|disabled),
//   OPERATOR, OPERATOR_SIG, ARKIV_ACCESS_KEY, ARKIV_RPC_URL, ARKIV_WS_URL, PORT.

import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { createPublicClient } from "@arkiv-network/sdk"
import { type Hex, formatEther, http, isAddress, isHex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { type NetworkName, networkToChain, resolveNetwork } from "./network/registry"
import { createLogger } from "./obs/logger"
import { watchProgress } from "./progress"
import { rpcOptions } from "./query"
import { sealKeyProviderFromRaw } from "./seal"
import { WORKER_VERSION, startWorker } from "./worker"

const STUCK_MS = 120_000

let shutdown: (() => Promise<void>) | undefined
let stopping = false
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping || !shutdown) process.exit(stopping ? 1 : 0)
    stopping = true
    console.log(`[OpenTrigger] ${sig}: finishing actions in flight…`)
    await shutdown()
    process.exit(0)
  })
}

const arg = process.argv[2]
if (arg === "-h" || arg === "--help" || arg === "help") {
  console.log(`OpenTrigger worker (${WORKER_VERSION})
Rules on Arkiv. Actions on time.

  npx arkiv-triggers            run a worker (reads the environment, then ./.env)
  npx arkiv-triggers new-key    print a new wallet to use as WORKER_KEY

Once the package is installed, the same command is also available as arkiv-triggers-worker.

Required: WORKER_KEY (funded with GLM)
Optional: WORKER_MODE (any|own), ARKIV_NETWORK (rabdi|tiramisu), WORKER_SEAL_KEY, WORKER_DB_PATH,
          LOG_FORMAT (json|pretty), ALLOW_PUBLIC_EXTEND (true|false), MAX_EXTEND_DAYS (90),
          MIN_GLM_ALERT (0.5), TG_TOKEN, TELEGRAM_INGRESS (polling|disabled),
          OPERATOR, OPERATOR_SIG, ARKIV_ACCESS_KEY, ARKIV_RPC_URL, ARKIV_WS_URL, PORT (/healthz, /readyz, /metrics)`)
  process.exit(0)
}
if (arg === "new-key") {
  const key = generatePrivateKey()
  console.log(`WORKER_KEY=${key}`)
  console.error(`\nAddress: ${privateKeyToAccount(key).address}
Put the line above in the worker's .env (never commit it), then fund the address before starting.`)
  process.exit(0)
}
if (arg) {
  console.error(`Unknown command "${arg}". Try --help.`)
  process.exit(1)
}

if (existsSync(".env")) process.loadEnvFile(".env")
const env = (name: string) => process.env[name]?.trim() || undefined

function fail(msg: string): undefined {
  console.error(msg)
  process.exitCode = 1
  return undefined
}

async function main() {
  const key = env("WORKER_KEY")
  if (!key) return fail("WORKER_KEY is not set. Run `npx arkiv-triggers new-key` to make one (never use your main wallet).")
  if (!isHex(key) || key.length !== 66) return fail("WORKER_KEY must be a 0x-prefixed 32-byte hex private key.")
  const mode = env("WORKER_MODE") ?? "any"
  if (mode !== "any" && mode !== "own") return fail(`WORKER_MODE must be "any" or "own", not "${mode}".`)

  const networkName = (env("ARKIV_NETWORK") ?? "rabdi") as NetworkName
  const net = resolveNetwork(networkName)
  const accessKey = env("ARKIV_ACCESS_KEY")
  const chain = networkToChain(net, accessKey)
  const explorer = net.explorerUrl ? `${net.explorerUrl}/address/` : ""
  const faucet = net.faucetUrl ?? "https://hub.arkiv.network/faucet"

  const operator = env("OPERATOR")
  const operatorSig = env("OPERATOR_SIG")
  if (operator && !isAddress(operator)) return fail("OPERATOR must be a wallet address.")
  if (!!operator !== !!operatorSig) return fail("Set OPERATOR and OPERATOR_SIG together (the signature comes from the dashboard's Link a worker step).")

  const sealRaw = env("WORKER_SEAL_KEY")
  if (sealRaw && (!isHex(sealRaw) || sealRaw.length !== 66)) {
    return fail("WORKER_SEAL_KEY must be a 0x-prefixed 32-byte hex private key.")
  }
  const sealKeyProvider = sealRaw ? sealKeyProviderFromRaw(sealRaw as Hex) : undefined

  const logFormat = env("LOG_FORMAT") === "json" ? "json" : "pretty"
  const logger = createLogger({
    format: logFormat,
    secrets: [key, sealRaw, env("TG_TOKEN"), accessKey].filter((s): s is string => !!s),
  })

  if (!accessKey) {
    logger.warn("ARKIV_ACCESS_KEY is not set: this worker uses Arkiv's anonymous query budget, which a busy worker can exhaust. Get a key at https://hub.arkiv.network/api-keys.")
  }

  const rpcUrl = env("ARKIV_RPC_URL") ?? net.rpcUrls[0]?.url
  const address = privateKeyToAccount(key as Hex).address
  const reader = createPublicClient({
    chain,
    transport: http(rpcUrl, rpcOptions(accessKey ? { "X-API-KEY": accessKey } : undefined)),
  })
  const balance = await reader.getBalance({ address })
  if (balance === 0n) return fail(`Worker ${address} has no GLM yet on ${net.slug}. Fund it at ${faucet}, then start again.`)

  const minGlmAlert = Number(env("MIN_GLM_ALERT") ?? "0.5")
  const allowPublicExtend = env("ALLOW_PUBLIC_EXTEND") === "true"
  const maxExtendDays = env("MAX_EXTEND_DAYS") ? Number(env("MAX_EXTEND_DAYS")) : 90
  const telegramIngress = env("TELEGRAM_INGRESS") ?? "polling"

  process.on("unhandledRejection", (e) => logger.error(`unhandled: ${(e as Error)?.message ?? e}`))

  let readProgress = () => 0n
  const watchdog = watchProgress(
    () => readProgress(),
    () => {
      logger.error(`firing loop made no block progress for ${STUCK_MS / 1000} s; exiting for the supervisor to restart`)
      process.exit(1)
    },
    STUCK_MS,
  )

  const worker = await startWorker({
    privateKey: key as Hex,
    mode,
    network: net,
    operator: operator as Hex | undefined,
    operatorSig: operatorSig as Hex | undefined,
    sealKeyProvider,
    dbPath: env("WORKER_DB_PATH") ?? "./opentrigger-worker.sqlite",
    allowPublicExtend,
    maxExtendDays: Number.isFinite(maxExtendDays) && maxExtendDays > 0 ? maxExtendDays : 90,
    telegramToken: env("TG_TOKEN"),
    telegramLinking: telegramIngress !== "disabled",
    logFormat,
    accessKey,
    rpcUrl: env("ARKIV_RPC_URL"),
    wsUrl: env("ARKIV_WS_URL"),
  })

  readProgress = () => worker.stats().lastBlock
  const reportBalance = async () => {
    try {
      const bal = await reader.getBalance({ address })
      const glm = Number(formatEther(bal))
      worker.metrics.walletBalanceGlm.set(glm, { network: net.slug, worker: address })
      if (glm < minGlmAlert) {
        logger.warn(`low GLM balance: ${glm.toFixed(4)} GLM (threshold ${minGlmAlert})`, { worker: address, network: net.slug })
      }
      return glm
    } catch {
      return undefined
    }
  }
  const initialGlm = await reportBalance()
  const balanceTimer = setInterval(() => void reportBalance(), 5 * 60_000)
  if (typeof (balanceTimer as any).unref === "function") (balanceTimer as any).unref()

  logger.info(`balance ${(initialGlm ?? Number(formatEther(balance))).toFixed(4)} GLM · ${explorer}${address}`)
  logger.info(`seal key v${worker.sealKeyVer} ${worker.sealKey}`)

  const port = Number(env("PORT"))
  const server = port
    ? createServer((req, res) => {
        if (req.url === "/metrics") {
          res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" })
          return void res.end(worker.metrics.renderPrometheus())
        }
        if (req.url === "/readyz") {
          const ok = worker.ready()
          res.writeHead(ok ? 200 : 503, { "content-type": "application/json" })
          return void res.end(JSON.stringify({ ready: ok, worker: worker.address, network: net.slug }))
        }
        if (req.url !== "/healthz") return void res.writeHead(404).end()
        const s = worker.stats()
        const ok = watchdog.healthy()
        res.writeHead(ok ? 200 : 503, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok, worker: worker.address, network: net.slug, version: WORKER_VERSION, ...s, lastBlock: String(s.lastBlock) }))
      }).listen(port, () => logger.info(`http endpoints on :${port} (/healthz, /readyz, /metrics)`))
    : undefined

  shutdown = async () => {
    clearInterval(balanceTimer)
    watchdog.stop()
    server?.close()
    await worker.stop()
  }
}

await main()
