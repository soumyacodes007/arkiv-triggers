#!/usr/bin/env node
// `npx arkiv-triggers` (or `arkiv-triggers-worker` once installed):
//   worker (default)           run a worker reading env + ./.env
//   new-key                    generate a fresh WORKER_KEY
//   validate [file] [--local]  validate opentrigger.json offline (CI PR gate)
//   diff [file]                compare opentrigger.json against live on-chain entities
//   deploy [file]              atomically deploy opentrigger.json via executeBatch
//   dry-run [file] [--from-block X --to-block Y]  simulate triggers against historical blocks
//   pause <slug> / resume <slug>  toggle paused flag on a deployed workflow/monitor

import { existsSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { ENTITY_EVENTS_ABI, createPublicClient, createWalletClient } from "@arkiv-network/sdk"
import { type Hex, formatEther, http, isAddress, isHex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { createCloudApiHandler } from "./cloud/api"
import { diffConfig, validateOpenTriggerConfig } from "./config"
import { VaultTransitSigner } from "./crypto/kms"
import { DeliveryQueue, MAX_REPLAY_WINDOW_MS, MemoryDeliveryStore } from "./delivery/dlq"
import { createTelegramHttpHandler } from "./delivery/telegram-webhook"
import { MonitorEngine } from "./engine/monitor"
import { type NetworkName, networkToChain, resolveNetwork } from "./network/registry"
import { createLogger } from "./obs/logger"
import { GasTankLedger, MemoryGasTankStore } from "./policy/gas-tank"
import { watchProgress } from "./progress"
import { rpcOptions } from "./query"
import { monitorToCreate, workflowToCreate } from "./schema-v2"
import { createTriggers } from "./sdk"
import { sealKeyProviderFromRaw } from "./seal"
import { WORKER_VERSION, startWorker } from "./worker"

const STUCK_MS = 120_000
const DELETED_EVENT = ENTITY_EVENTS_ABI.find((e: any) => e.type === "event" && e.name === "EntityDeleted") as any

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

const args = process.argv.slice(2)
const cmd = args[0]

function fail(msg: string): undefined {
  console.error(msg)
  process.exitCode = 1
  return undefined
}

function flagValue(name: string): string | undefined {
  const idx = args.indexOf(name)
  return idx !== -1 ? args[idx + 1] : undefined
}

function configPath(fallback = "opentrigger.json"): string {
  const firstPositional = args.slice(1).find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--from-block" && args[args.indexOf(a) - 1] !== "--to-block")
  return firstPositional ?? fallback
}

function loadConfig(file: string, mode: "local" | "public") {
  if (!existsSync(file)) throw new Error(`config file not found: ${file}`)
  const raw = JSON.parse(readFileSync(file, "utf8"))
  const res = validateOpenTriggerConfig(raw, { mode })
  for (const w of res.warnings) console.warn(`[OpenTrigger] WARN ${w}`)
  if (!res.ok) {
    for (const e of res.errors) console.error(`[OpenTrigger] ERROR ${e}`)
    throw new Error(`${res.errors.length} validation error(s) in ${file}`)
  }
  return res.config
}

if (cmd === "-h" || cmd === "--help" || cmd === "help") {
  console.log(`OpenTrigger (${WORKER_VERSION})
Monitoring, keep-alives & durable workflows for Arkiv.

  npx arkiv-triggers                            run a worker (reads env, then ./.env)
  npx arkiv-triggers new-key                    print a new wallet to use as WORKER_KEY
  npx arkiv-triggers validate [file] [--local]  validate opentrigger.json offline
  npx arkiv-triggers diff [file]                diff opentrigger.json against Arkiv
  npx arkiv-triggers deploy [file]              deploy opentrigger.json via executeBatch
  npx arkiv-triggers dry-run [file] --from-block X --to-block Y
  npx arkiv-triggers pause <slug>               pause a deployed workflow or monitor
  npx arkiv-triggers resume <slug>              resume a paused workflow or monitor
  npx arkiv-triggers replay --since <iso> --until <iso> [--workflow <key>]`)
  process.exit(0)
}

if (cmd === "new-key") {
  const key = generatePrivateKey()
  console.log(`WORKER_KEY=${key}`)
  console.error(`\nAddress: ${privateKeyToAccount(key).address}
Put the line above in the worker's .env (never commit it), then fund the address before starting.`)
  process.exit(0)
}

if (existsSync(".env")) process.loadEnvFile(".env")
const env = (name: string) => process.env[name]?.trim() || undefined

async function runGitOps(subcmd: string) {
  if (subcmd === "replay") {
    const sinceArg = flagValue("--since")
    const untilArg = flagValue("--until")
    const workflow = flagValue("--workflow")
    if (!sinceArg || !untilArg) return fail("replay requires --since <ISO> --until <ISO>")
    const sinceMs = Date.parse(sinceArg)
    const untilMs = Date.parse(untilArg)
    if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs)) return fail("invalid ISO timestamp for --since or --until")
    if (untilMs < sinceMs) return fail("--until must be >= --since")
    if (untilMs - sinceMs > MAX_REPLAY_WINDOW_MS) return fail("replay window cannot exceed 14 days")
    const apiUrl = flagValue("--api-url") ?? env("CLOUD_API_URL")
    const apiKey = env("CLOUD_API_KEY")
    if (apiUrl && apiKey) {
      const res = await fetch(`${apiUrl.replace(/\/$/, "")}/v1/dlq/replay`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ since: sinceArg, until: untilArg, workflowKey: workflow }),
      })
      const json = await res.json().catch(() => ({}))
      console.log(JSON.stringify(json, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    console.log(JSON.stringify({ ok: true, mode: "validated", since: sinceArg, until: untilArg, workflow: workflow ?? "all", note: "Set CLOUD_API_URL + CLOUD_API_KEY (or --api-url) to execute live replay" }, null, 2))
    return
  }

  if (subcmd === "validate") {
    const file = configPath()
    const mode = args.includes("--local") ? "local" : "public"
    const cfg = loadConfig(file, mode)
    console.log(`[OpenTrigger] OK ${file} (${cfg.workflows?.length ?? 0} workflows, ${cfg.monitors?.length ?? 0} monitors, ${Object.keys(cfg.destinations ?? {}).length} destinations; mode=${mode})`)
    return
  }

  const networkName = (env("ARKIV_NETWORK") ?? "rabdi") as NetworkName
  const net = resolveNetwork(networkName)
  const accessKey = env("ARKIV_ACCESS_KEY")
  const chain = networkToChain(net, accessKey)
  const rpcUrl = env("ARKIV_RPC_URL") ?? net.rpcUrls[0]?.url

  if (subcmd === "dry-run") {
    const file = configPath()
    const cfg = loadConfig(file, "local")
    const fromArg = flagValue("--from-block")
    const toArg = flagValue("--to-block")
    if (!fromArg || !toArg) return fail("dry-run requires --from-block <N> --to-block <M>")
    const fromBlock = BigInt(fromArg)
    const toBlock = BigInt(toArg)
    const reader = createPublicClient({ chain, transport: http(rpcUrl, rpcOptions(accessKey ? { "X-API-KEY": accessKey } : undefined)) })
    const logs = await reader.getLogs({ address: net.eventsAddress, event: DELETED_EVENT, fromBlock, toBlock })
    const monEngine = new MonitorEngine()
    for (const l of logs as any[]) {
      monEngine.recordEvent({
        event: "EntityDeleted",
        block: typeof l.blockNumber === "bigint" ? l.blockNumber : toBlock,
        entityKey: l.args?.entityKey,
        data: { entityKey: l.args?.entityKey },
      })
    }
    const matches = (cfg.monitors ?? []).flatMap((m) => {
      if (m.watch.kind === "monitor.anomaly") {
        const hit = monEngine.evaluateAnomaly(m, toBlock)
        return hit ? [hit] : []
      }
      return []
    })
    console.log(JSON.stringify({ file, network: net.slug, fromBlock: fromBlock.toString(), toBlock: toBlock.toString(), logsScanned: logs.length, monitorMatches: matches }, null, 2))
    return
  }

  const key = env("DEPLOYER_KEY") ?? env("WORKER_KEY")
  if (!key || !isHex(key) || key.length !== 66) return fail("Set DEPLOYER_KEY or WORKER_KEY (0x + 64 hex) for diff/deploy/pause/resume.")
  const account = privateKeyToAccount(key as Hex)
  const wallet: any = createWalletClient({ chain, transport: http(rpcUrl, rpcOptions(accessKey ? { "X-API-KEY": accessKey } : undefined)), account })
  const t = createTriggers({ wallet, network: net, accessKey, rpcUrl })

  if (subcmd === "diff" || subcmd === "deploy") {
    const file = configPath()
    const cfg = loadConfig(file, args.includes("--local") ? "local" : "public")
    const [liveWfs, liveMons] = await Promise.all([
      t.listWorkflows({ creator: account.address, app: cfg.app }),
      t.listMonitors({ creator: account.address, app: cfg.app }),
    ])
    const diff = diffConfig(cfg, liveWfs, liveMons)
    console.log(JSON.stringify(diff, null, 2))
    if (subcmd === "diff") return

    const creates: any[] = []
    for (const item of diff.workflows) {
      if (item.op === "create" || item.op === "update") {
        const def = (cfg.workflows ?? []).find((w) => w.slug === item.slug)!
        const nextVer = item.op === "update" ? (item.liveVersion ?? def.version) + 1 : def.version
        creates.push(workflowToCreate({ ...def, app: cfg.app, version: nextVer, source: "cli" }))
      }
    }
    for (const item of diff.monitors) {
      if (item.op === "create" || item.op === "update") {
        const def = (cfg.monitors ?? []).find((m) => m.slug === item.slug)!
        creates.push(monitorToCreate({ ...def, app: cfg.app }))
      }
    }
    if (!creates.length) {
      console.log("[OpenTrigger] nothing to deploy; already in sync")
      return
    }
    const res = await wallet.executeBatch({ creates })
    console.log(`[OpenTrigger] deployed ${creates.length} entity(s) in tx ${res.txHash}`)
    return
  }

  if (subcmd === "pause" || subcmd === "resume") {
    const slug = args[1]
    if (!slug) return fail(`Usage: npx arkiv-triggers ${subcmd} <slug>`)
    const paused = subcmd === "pause"
    const [wfs, mons] = await Promise.all([
      t.listWorkflows({ creator: account.address }),
      t.listMonitors({ creator: account.address }),
    ])
    const wf = wfs.find((w) => w.slug === slug)
    if (wf) {
      const res = await t.pauseWorkflow(wf.key, paused)
      console.log(`[OpenTrigger] ${subcmd}d workflow "${slug}" (${wf.key}) tx=${res.txHash}`)
      return
    }
    const mon = mons.find((m) => m.slug === slug)
    if (mon) {
      const res = await t.pauseMonitor(mon.key, paused)
      console.log(`[OpenTrigger] ${subcmd}d monitor "${slug}" (${mon.key}) tx=${res.txHash}`)
      return
    }
    return fail(`No workflow or monitor with slug "${slug}" found for ${account.address}`)
  }

  return fail(`Unknown command "${subcmd}". Try --help.`)
}

async function runWorkerDaemon() {
  const key = env("WORKER_KEY")
  const vaultAddr = env("VAULT_ADDR")
  const vaultToken = env("VAULT_TOKEN")
  const vaultKeyName = env("VAULT_KEY_NAME")
  const workerAddrEnv = env("WORKER_ADDRESS")
  const useVault = !key && !!vaultAddr && !!vaultToken && !!vaultKeyName && !!workerAddrEnv

  if (!key && !useVault) {
    return fail("Set WORKER_KEY (or VAULT_ADDR + VAULT_TOKEN + VAULT_KEY_NAME + WORKER_ADDRESS for Vault KMS). Run `npx arkiv-triggers new-key` to make one.")
  }
  if (key && (!isHex(key) || key.length !== 66)) return fail("WORKER_KEY must be a 0x-prefixed 32-byte hex private key.")
  if (useVault && !isAddress(workerAddrEnv!)) return fail("WORKER_ADDRESS must be a valid 0x address when using Vault KMS.")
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
  if (useVault && !sealRaw) {
    return fail("WORKER_SEAL_KEY is required when using Vault KMS signer mode.")
  }
  const sealKeyProvider = sealRaw ? sealKeyProviderFromRaw(sealRaw as Hex) : undefined
  const vaultSigner = useVault
    ? VaultTransitSigner({
        address: workerAddrEnv as Hex,
        endpoint: vaultAddr!,
        token: vaultToken!,
        keyName: vaultKeyName!,
      })
    : undefined

  const logFormat = env("LOG_FORMAT") === "json" ? "json" : "pretty"
  const logger = createLogger({
    format: logFormat,
    secrets: [key, vaultToken, sealRaw, env("TG_TOKEN"), env("CLOUD_API_KEY"), accessKey].filter((s): s is string => !!s),
  })

  if (!accessKey) {
    logger.warn("ARKIV_ACCESS_KEY is not set: this worker uses Arkiv's anonymous query budget, which a busy worker can exhaust. Get a key at https://hub.arkiv.network/api-keys.")
  }

  const rpcUrl = env("ARKIV_RPC_URL") ?? net.rpcUrls[0]?.url
  const address = vaultSigner ? vaultSigner.address : privateKeyToAccount(key as Hex).address
  const reader = createPublicClient({
    chain,
    transport: http(rpcUrl, rpcOptions(accessKey ? { "X-API-KEY": accessKey } : undefined)),
  })
  const balance = await reader.getBalance({ address })
  if (balance === 0n) return fail(`Worker ${address} has no GLM yet on ${net.slug}. Fund it at ${faucet}, then start again.`)

  const minGlmAlert = Number(env("MIN_GLM_ALERT") ?? "0.5")
  const allowPublicExtend = env("ALLOW_PUBLIC_EXTEND") === "true"
  const maxExtendDays = env("MAX_EXTEND_DAYS") ? Number(env("MAX_EXTEND_DAYS")) : 90
  const receiptModeRaw = env("RECEIPT_MODE")
  const receiptMode = receiptModeRaw === "signed" ? "signed" : "onchain"
  const enableV2 = env("ENABLE_V2") !== "false"
  const telegramToken = env("TG_TOKEN")
  const telegramWebhookSecret = env("TELEGRAM_WEBHOOK_SECRET")
  const telegramIngress = env("TELEGRAM_INGRESS") ?? "polling"
  const useTelegramWebhook = telegramIngress === "webhook" && !!telegramToken && !!telegramWebhookSecret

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

  const cloudApiKey = env("CLOUD_API_KEY")
  const deliveryQueue = cloudApiKey ? new DeliveryQueue(new MemoryDeliveryStore()) : undefined
  const gasTank = cloudApiKey ? new GasTankLedger(new MemoryGasTankStore()) : undefined

  const worker = await startWorker({
    ...(vaultSigner ? { signer: vaultSigner } : { privateKey: key as Hex }),
    mode,
    network: net,
    operator: operator as Hex | undefined,
    operatorSig: operatorSig as Hex | undefined,
    sealKeyProvider,
    dbPath: env("WORKER_DB_PATH") ?? "./opentrigger-worker.sqlite",
    allowPublicExtend,
    maxExtendDays: Number.isFinite(maxExtendDays) && maxExtendDays > 0 ? maxExtendDays : 90,
    receiptMode,
    enableV2,
    deliveryQueue,
    telegramToken,
    telegramLinking: telegramIngress === "polling" && !useTelegramWebhook,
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
  const telegramHandler = useTelegramWebhook
    ? createTelegramHttpHandler({ secretToken: telegramWebhookSecret!, botToken: telegramToken!, log: (m) => logger.info(m) })
    : undefined
  const cloudApiHandler = cloudApiKey
    ? createCloudApiHandler({
        apiKey: cloudApiKey,
        version: WORKER_VERSION,
        deliveryQueue,
        gasTank,
        getStats: () => worker.stats(),
        log: (m) => logger.info(m),
      })
    : undefined
  const server = port
    ? createServer((req, res) => {
        if (req.url === "/telegram/webhook" && telegramHandler) {
          return telegramHandler(req, res)
        }
        if (req.url?.startsWith("/v1/") && cloudApiHandler) {
          void cloudApiHandler(req, res)
          return
        }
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
      }).listen(port, () => logger.info(`http endpoints on :${port} (/healthz, /readyz, /metrics${telegramHandler ? ", /telegram/webhook" : ""})`))
    : undefined

  shutdown = async () => {
    clearInterval(balanceTimer)
    watchdog.stop()
    server?.close()
    await worker.stop()
  }
}

if (cmd && ["validate", "dry-run", "diff", "deploy", "pause", "resume", "replay"].includes(cmd)) {
  try {
    await runGitOps(cmd)
  } catch (e) {
    fail((e as Error).message)
  }
} else if (cmd) {
  fail(`Unknown command "${cmd}". Try --help.`)
} else {
  await runWorkerDaemon()
}
