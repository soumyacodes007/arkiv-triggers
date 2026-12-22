# OpenTrigger (`arkiv-triggers`) v2.0 — Production Architecture Specification

> **Status:** Target Production Architecture (v2.0)  
> **Scope:** Open-Source Core ([arkiv-triggers](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers), MIT) + OpenTrigger Cloud Control Plane + Studio Canvas Interface ([arkiv-triggers-dashboard](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers-dashboard))  
> **Target Network:** Arkiv Rabdi Testnet (`chainId: 7794095`) -> Arkiv Mainnet (`@arkiv-network/sdk@1.0.1+`)  
> **Last Audited Against Codebase:** v1 (`arkiv-triggers@0.1.2`, `@arkiv-network/sdk@0.8.1`)

---

## 1. Executive Summary, Design Philosophy & System Goals

**OpenTrigger** is verifiable monitoring, keep-alive automation, and durable workflow infrastructure built natively for **Arkiv DB-Chain** (`$GLM`-metered ephemeral Web3 database entities).

Where v1 proved the core hackathon primitive — watching Arkiv entities and executing simple single-step rules (`expire` / `block` -> `receipt` / `extend` / `webhook` / `telegram`) — serious Web3 teams running production protocols, AI agent memory stores, DePIN registries, and cross-chain pipelines on Arkiv cannot rely on single-step, single-node best-effort scripts. They require:

1. **Continuous Protocol Monitoring & Anomaly Detection** (OpenZeppelin Monitor discipline): collection-level expiry watchdogs, event/mutation stream filters, sliding-window anomaly thresholds, dead-man's switches, worker `$GLM` / Arkiv Hub quota monitors, GitOps declarative deployment (`opentrigger.json`), and `shadow: true` dry-run simulations.
2. **Rich, Durable Workflow Primitives Beyond `IF/ELSE`** (Trigger.dev / Temporal durability): multi-step DAGs, `switch` routing, quorum gates, EIP-191/EIP-712 human approvals, parallel fan-out/fan-in, batch mapping, alert debouncing/digests, sliding cooldowns, saga `try/compensate` rollbacks, and **Waitpoints mapped directly onto Arkiv entity TTL**.
3. **Svix-Grade Delivery, Security & Auditability**: replay-protected HMAC/EIP-191 webhook signatures (`x-trg-timestamp`), zero-downtime key rotation, DNS-rebinding-safe SSRF HTTP client (`undici`), per-endpoint circuit breakers, Dead-Letter Queues (DLQ) with bulk point-in-time replay, and end-to-end X25519+AAD sealed secrets.
4. **Non-Breakable Execution & Clean Unit Economics**: O(1) local event indexing (eliminating RPC storms), shared block-clock scheduling, nonce-safe receipt-verified group-commit transactions, decoupled KMS/HSM signing vs sealing keys, and an explicit OSS-to-Cloud `PolicyEngine` seam with a **Prepaid Gas Tank** (`$GLM` + 15-25% margin) that closes v1's open-wallet drain vector.

### 1.1 Positioning Matrix

| Capability | OpenZeppelin Monitor | Svix | Trigger.dev / Temporal | Gelato / Chainlink | **OpenTrigger v2 (Arkiv Native)** |
|---|---|---|---|---|---|
| **Ephemeral DB TTL Triggers (`$expiresAt`)** | No | No | No (cron/timers only) | No (EVM blocks only) | **Native first-class primitive** |
| **On-Chain Verifiable Execution Receipts** | Off-chain logs | Off-chain attempts | DB run history | On-chain tx only | **Dual (`onchain` + `signed` Merkle)** |
| **Declarative GitOps Monitoring (`opentrigger.json`)** | Yes | API/UI | Code-first SDK | Contract-first | **Hybrid (`opentrigger.json` + Studio Canvas + SDK)** |
| **Durable Waitpoints (`wait.entity`, `wait.quorum`)** | No | No | Yes (DB waitpoints) | No | **Arkiv TTL IS the waitpoint timeout** |
| **Webhook Security & DLQ Replay** | Basic retries | Gold standard | Task retries | N/A | **Svix-grade (DNS-pinned SSRF, timestamps, DLQ)** |
| **Prepaid Gas Abstraction (`$GLM`)** | N/A | N/A | N/A | 1Balance | **Prepaid Gas Tank (Stripe / USDC / `$GLM`)** |

### 1.2 Core Design Invariants (CROPS-Aligned)

Every engineering decision in v2 preserves these non-negotiable invariants (extending [AGENTS.md](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/AGENTS.md)):

1. **Zero Plaintext Secrets On-Chain:** Rules, workflows, monitors, and receipts on Arkiv are globally readable. Bot tokens, webhook bearer headers, Slack/Discord webhook URLs, and Telegram chat IDs MUST remain in environment/KMS/Vault or be X25519-sealed (`sealed:v2:`) with AAD binding to `(workflowKey, workerAddress, fieldName)`. Even hashed PII/secrets are prohibited on-chain.
2. **Zero Arbitrary Code in On-Chain Entities:** Public and shared workers execute ONLY deterministic, fixed-menu actions and a non-Turing-complete expression AST with bounded depth and step count. `onFire` custom callbacks remain strictly local to a self-hoster's `WORKER_MODE=own` process and are never hydrated from chain state.
3. **Arkiv Schema Discipline:** All attribute names match `^[a-z][a-z0-9._-]*$` (strictly lowercase — `fireat`, `nextrun`, `rulecreator`, never camelCase), stay within `MAX_NAME_BYTES`, `MAX_STRING_BYTES` (128 B), and `MAX_ATTRIBUTES`, and every numerically queried field uses `u64(...)` (never bare `i32`).
4. **One Serialized Nonce-Safe Writer per Wallet:** No concurrent direct `walletClient` writes outside `Writer`. Every transaction is tracked by explicit local nonce and pre-computed `txHash` with receipt verification before any retry.
5. **No Native Arkiv Expiry Event:** Arkiv nodes emit no `EntityExpired` log, and expiry only hides entities from active queries while transaction history persists. OpenTrigger computes deadlines deterministically via a shared `BlockClock`, confirms entity state at execution time via `getEntity`, and resolves `expired` vs `deleted` cleanly in O(1) via its indexed `EntityDeleted` stream.
6. **MIT License Purity:** The open-source core (`arkiv-triggers`) remains strictly **MIT-licensed**. Architectural lessons from `OpenZeppelin/openzeppelin-monitor` (AGPL-3.0) inform config shape and bounded recovery concepts only; zero AGPL source code is ever copied. Implementation patterns for webhook hardening and durable waitpoints are written clean-room in TypeScript (compatible with Svix MIT and Trigger.dev Apache-2.0 concepts).

### 1.3 Explicit Non-Goals

- **Not an n8n / Zapier Clone (No 400 OAuth Connectors):** Maintaining hundreds of third-party OAuth tokens creates massive security liability and engineering drag. OpenTrigger ships native primitives for Arkiv, EVM L2s, HTTP Webhooks (Svix-signed + custom JSON templates), Telegram, Discord, Slack, PagerDuty, Email, Cold Storage (IPFS/S3/Arweave), and MCP, plus **one official `n8n-nodes-arkiv-triggers` package** that unlocks 400+ SaaS integrations inside n8n.
- **No Speculative Protocol Token (`$TRG`):** Arkiv already has `$GLM` for storage and execution gas. Launching a governance/fee token adds regulatory friction and UX penalties without solving a technical problem. OpenTrigger Cloud bills in USD (Stripe), USDC, or `$GLM` via a transparent Prepaid Gas Tank.
- **No Arbitrarily Scripted Public Compute Sandbox:** Running untrusted user JavaScript/Wasm inside multi-tenant public workers widens the blast radius for SSRF, CPU starvation, and wallet drain. Complex custom compute belongs behind the user's verified webhook or local `onFire` self-hosted worker.

### 1.4 Production SLOs & Quantitative Targets

| Metric | v1 (`0.1.2`) Baseline | v2 Self-Hosted Target | v2 Cloud HA Target |
|---|---|---|---|
| **Trigger Fire Accuracy (`block` / `expire`)** | 0-3 blocks (in single-pass tests) | <= 2 blocks P99 (0 missed deadlines) | <= 1 block P99 (`>= 99.99%` on-time) |
| **Duplicate Execution Rate** | 0 in 2-worker batch (vulnerable on writer timeout) | **0** (receipt-verified writer + epoch idempotency) | **0** (fenced Postgres/Redis + epoch idempotency) |
| **`wasDeleted()` RPC Cost per Expiration** | 1-130+ `eth_getLogs` calls at fire time | **0 RPC calls** (O(1) local SQLite index) | **0 RPC calls** (O(1) Postgres index) |
| **`eth_blockNumber` RPC Rate (20 deadlines)** | ~40 calls/sec (per-deadline 500ms loops) | **<= 0.5 calls/sec** (1 shared `BlockClock`) | **<= 0.5 calls/sec** (shared WS `newHeads`) |
| **On-Chain Claim Gas Overhead** | 100% (every deadline needs 1 claim tx) | ~15% reduction (Rendezvous primary/backup) | **0 on-chain claim tx** (`CloudCoordinator`) |
| **Webhook Delivery Durability** | In-lease 30s only; lost after lease | SQLite retry queue up to 24h | Svix-grade 7-step backoff (36h) + DLQ + Replay |
| **Memory Growth over 30-Day Uptime** | Unbounded (`done`, `targets`, `backoff`, `watch`) | Bounded LRU + TTL pruning (< 256 MB RSS) | Bounded LRU + Postgres state (< 512 MB/replica) |

---

## 2. Forensic Audit of v1 Codebase & SDK 1.0 / Rabdi Migration Gaps

Direct line-by-line inspection of `arkiv-triggers@0.1.2` revealed **12 concrete production landmines** alongside breaking protocol shifts between Arkiv **Tiramisu (`7738577`)** and **Rabdi (`7794095`)** / `@arkiv-network/sdk@1.0.1`.

### 2.1 v1 Codebase Landmine Inventory

| # | Severity | Exact Location | Observed v1 Behavior & Failure Mode | v2 Production Remediation |
|---|---|---|---|---|
| **1** | **CRITICAL** | [src/worker.ts#L126-L150](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L126-L150) | `Writer.#pump()` retries a failed `executeBatch` by running `this.#send([j])` individually (`L144`) **without checking whether the batch tx already mined** after an HTTP timeout or gateway error -> **silent double writes** (double receipts or double `extend`). Also `#pump()` flips `#busy = true` synchronously, so sequential `await` calls prevent coalescing while parallel `Promise.all` bursts work unevenly. | Replace blind retry with **Receipt-Verified Nonce Recovery**: pre-compute `txHash`, track local monotonic `nonce`, query `getTransactionReceipt` + `getTransactionCount("pending")` on failure before deciding RBF vs rebuild. Add explicit coalescing window (`150ms`). |
| **2** | **CRITICAL** | [src/worker.ts#L202-L208](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L202-L208) & [src/actions/extend.ts#L12](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/actions/extend.ts#L12) | `mayFire()` accepts any stranger's `worker: "any"` rule with **zero economic or budget check**, including arbitrary `extendDays` (`ExpirationTime.fromDays(days)` at L12). Furthermore, `fromDays(days)` **resets expiry from `now`**, shortening or misaligning rules targeting an existing future `$expiresAt` instead of extending additively! | Introduce `PolicyEngine` (`canExecute` / `onExecuted`) gating execution by tier/Gas Tank/allowlist, forbid free public `extend`, support `mode: "additive" \| "fromNow"`, and cap `maxExtendDays` per rule & tenant. |
| **3** | **CRITICAL** | [src/worker.ts#L251-L259](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L251-L259) | `wasDeleted()` scans `eth_getLogs` in `10_000n` block slices from `rule.createdAt` to `head` **inside the 60s claim lease at fire time**. A 30-day-old rule spans ~1.3M blocks (~130 sequential RPC calls) — exhausting Arkiv quota and blowing the claim lease. | Eliminate fire-time log scans completely via a **continuous Event Ingester** persisting `EntityDeleted` keys into SQLite/Postgres -> **O(1) local check in < 1ms**. |
| **4** | **HIGH** | [src/worker.ts#L338-L353](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L338-L353) | `fireBatch()` spawns independent `untilBlock(d)` loops per distinct deadline (`L339`), each polling `getBlockNumber()` every `500ms` (`L351`). 20 simultaneous deadlines generate **40 RPC calls/sec** until blocks arrive. | Replace all `untilBlock` loops with a single **Shared `BlockClock` Broadcaster** (WebSocket `newHeads` + single HTTP fallback) backed by a min-heap scheduler. |
| **5** | **HIGH** | [src/worker.ts#L276-L281](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L276-L281) & [L323-L327](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L323-L327) | `liveClaims()` fetches **every live claim on the entire chain** unscoped (`eq("type", "trg.claim")`), and `fireBatch()` runs up to 11 sequential full rescans separated by `1_000ms` sleeps. | Scope claim queries strictly to active contender rule keys in batch `in(...)` filters, use **Rendezvous Hashing** (primary/backup) to avoid contention, and bypass on-chain claims entirely via `CloudCoordinator` in Cloud HA mode. |
| **6** | **HIGH** | [src/query.ts#L68](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/query.ts#L68) & [src/worker.ts#L210-L227](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L210-L227) | `pageAll()` calls `.limit(200).atBlock(head)` — **`.atBlock()` was removed in Arkiv Rabdi / `@arkiv-network/sdk@1.0.1`**. Meanwhile `loadRules()` re-downloads every `trg.rule` on Arkiv every 30-60s with no incremental cursor and caps batches at `MAX_BATCH = 50` with no per-creator fairness. | Update `query.ts` to SDK 1.0.1 cursor pagination + timestamp/block watermarks; maintain incremental rule state driven by `EntityCreated/Updated/Deleted`; apply **Weighted Fair Queuing** across creators. |
| **7** | **HIGH** | [src/worker.ts#L539-L545](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L539-L545) & [L499](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L499) | **Fake Missed-Block Recovery:** `startWorker` reads `latest.lastBlock` from its previous heartbeat and logs `resuming from block ...`, then `pass()` immediately overwrites `stats.lastBlock = head` on tick 1 (`L499`) without ever replaying missed blocks, logs, or state transitions between `latest.lastBlock` and `head`. | Implement real **Bounded Missed-Block Recovery** (inspired by OZ Monitor's recovery queue) replaying `[checkpoint + 1, head]` capped by `maxBlockAge` and `maxBlocksPerRun`, persisting checkpoints atomically in SQLite/Postgres. |
| **8** | **HIGH** | [src/webhook.ts#L6-L44](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/webhook.ts#L6-L44) & [src/actions/webhook.ts#L15-L106](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/actions/webhook.ts#L15-L106) | **Webhook Security & Socket Leaks:** (a) Signs raw `body` only with no `x-trg-timestamp` -> indefinite replay attacks; (b) no key-rotation support; (c) `assertPublicUrl()` runs `dns.lookup` separately before `fetch()` -> **DNS rebinding TOCTOU**; (d) `isPrivate()` misses NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`), Teredo (`2001::/32`), documentation (`2001:db8::/32`), and hex IPv4-mapped IPv6; (e) `res.body` is never consumed/cancelled -> **undici connection/socket leak**; (f) unbounded response read / no jitter / ignores `Retry-After`. | Upgrade to **Svix-grade Delivery**: sign `"{eventId}.{timestamp}.{body}"` with `toleranceSec = 300`, multi-key rotation, custom `undici.Agent` DNS-pinned socket lookup + full IPv4/IPv6 CIDR blocklist, 20 KB body read cap + mandatory `body.cancel()`, jittered retries, endpoint circuit breaker, and DLQ replay. |
| **9** | **MEDIUM** | [src/worker.ts#L184-L189](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L184-L189) & [src/sdk.ts#L222-L224](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/sdk.ts#L222-L224) | **Unbounded Memory Leaks:** `done` Set, `backoff` Map, `targets` Map (never deletes expired targets), and SDK `watch()` `seenReceipts`/`seenRules` Sets grow monotonically until process OOM. | Replace raw `Set`/`Map` with **size-bounded LRU + TTL-evicting caches** (`maxEntries`, sweep interval). |
| **10** | **MEDIUM** | [src/worker.ts#L394-L421](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L394-L421) & [L363](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L363) | **Head-of-Line Receipt Blocking & Fixed Block Duration Assumption:** One slow webhook (taking 28s of retries) blocks receipts for all other rules in the same deadline batch (`Promise.all` at L394), risking claim lease expiry. Line 363 assumes `2s` blocks (`LIFETIMES.claimSeconds / 2`), failing on chains with different `blockDuration`. | Submit receipts **as each rule settles** via priority queue (coalesced in 150ms windows), decouple async webhook long-tail retries from claim leases, and compute lease blocks dynamically from `network.blockTimeMs`. |
| **11** | **MEDIUM** | [src/actions/telegram.ts#L67-L96](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/actions/telegram.ts#L67-L96) & [src/seal.ts#L23-L26](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/seal.ts#L23-L26) | **HA Blocker & KMS Blocker:** `startTelegramLinking()` long-polls Telegram `getUpdates` directly inside the worker (`409 Conflict` if >= 2 replicas share a `TG_TOKEN`). Meanwhile `workerSealKeys(workerPrivateKey)` requires the raw EVM signing private key in memory, making **AWS/GCP KMS, Turnkey, or Vault EVM signers impossible**. | Support stateless Telegram webhook mode (`POST /telegram/webhook`) for multi-replica HA, and **decouple `SEAL_KEY`** from EVM `SignerProvider` with `sealKeyVersion` + `sealed:v2:` AAD context binding. |
| **12** | **MEDIUM** | [src/schema.ts#L31](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/schema.ts#L31), [src/sdk.ts#L29-L30](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/sdk.ts#L29-L30), [src/feed.ts#L19](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/feed.ts#L19), [src/cli.ts#L95](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/cli.ts#L95) | Hardcoded `tiramisu` chain, `BLOCK_SECONDS = 2`, `ARKIV_EVENTS_ADDRESS = 0x4400...0044`, plain `console.log` text, no runtime balance alert (balance checked only once at startup L98), no `/metrics`, and no CI workflow. | Abstract `NetworkConfig` registry, runtime balance & quota monitors, structured JSON logging, Prometheus `/metrics`, and automated CI/CD. |

### 2.2 Arkiv Rabdi (`7794095`) & `@arkiv-network/sdk@1.0.1` Breaking Changes

1. **Tiramisu (`7738577`) Deprecation -> Rabdi (`7794095`):** Default RPC/WS moves to `https://rpc.rabdi.db-chain.testnet.arkiv.network` / `wss://rpc.rabdi.db-chain.testnet.arkiv.network` (and ultimately Arkiv Mainnet). All hardcoded `tiramisu` imports must become configurable `NetworkConfig` definitions.
2. **Removal of `.atBlock(head)` Query Modifier:** Arkiv nodes now support latest-state indexed queries rather than historical point-in-time entity snapshots. [src/query.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/query.ts#L68) and [src/worker.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L221) must replace snapshot `.atBlock(head)` pagination with cursor-based incremental high-water marks (`gte("firedat", ...)` / `$createdAt` overlap margins + idempotent dedupe sets).
3. **Query Operator & Auth Updates:** Negative operators (`not`/`ne`) are unsupported on indexed entity queries, reinforcing positive attribute design (`status`, `paused`, `ver`) and post-filter AST evaluation in the worker; API access keys pass cleanly via SDK chain/transport header configuration.

---

## 3. High-Level System Architecture & Deployment Topologies

OpenTrigger v2 separates **public verifiable intent & proof (Arkiv)** from **execution coordination, secret handling, delivery durability, and billing (Worker + Control Plane)** through strict TypeScript interfaces.

### 3.1 System Context & Layer Architecture

```mermaid
flowchart TD
    subgraph L1["Layer 1: Authoring and Clients"]
        SDK["TypeScript SDK (@arkiv-network/sdk 1.0.1)"]
        STUDIO["Studio Canvas UI (Repo 2: React Flow + Dagre)"]
        GITOPS["GitOps CLI (opentrigger.json deploy / dry-run)"]
        MCP["arkiv-triggers-mcp (AI Agent Tools)"]
        N8N["n8n-nodes-arkiv-triggers (400+ SaaS)"]
    end

    subgraph L2["Layer 2: Arkiv DB-Chain (Public Verifiable State)"]
        ENTITIES["Entities: trg.workflow, trg.monitor, trg.run, trg.waitpoint"]
        PROOFS["Coordination & Audit: trg.claim, trg.receipt, trg.worker"]
        EVENTS["Entity Logs (Created, Updated, Deleted, Extended, Transferred)"]
    end

    subgraph L3["Layer 3: OpenTrigger Worker Core (MIT Open-Source)"]
        NET["Network Registry & Weighted Multi-RPC + Quota Guard"]
        CLOCK["Shared BlockClock & Event Ingester + Bounded Recovery"]
        ENGINE["Workflow & Monitor Engine (DAG, Expressions, Waitpoints)"]
        COORD["Pluggable Coordinator (OnChain HRW vs Cloud Redis/PG)"]
        POLICY["Pluggable PolicyEngine (Local vs Cloud Gas Tank)"]
        WRITER["Receipt-Verified Nonce-Safe Group-Commit Writer"]
        DELIVERY["Hardened Delivery & DLQ (Svix Signer, DNS-Pinned Undici, Circuit Breaker)"]
        STORE[("Checkpoint Store: SQLite (OSS) / Postgres (Cloud)")]
    end

    subgraph L4["Layer 4: OpenTrigger Cloud Control Plane (Managed SaaS)"]
        TANK["Prepaid Gas Tank & Billing Ledger (Stripe / USDC / GLM)"]
        HA_LOCK["Redis / Postgres HA Lease Coordinator & Replay API"]
        TG_HOOK["Stateless Telegram & Inbound Webhook Ingress"]
    end

    subgraph L5["Layer 5: External Targets and Cross-Chain"]
        HOOKS["Customer HTTPS Webhooks & Slack / Discord / PagerDuty"]
        COLD["Cold Archival (IPFS / S3 / Arweave)"]
        EVM["EVM L2 Relayer (Base, Arbitrum, Optimism)"]
    end

    SDK --> ENTITIES
    STUDIO --> SDK
    GITOPS --> SDK
    MCP --> SDK
    N8N --> HOOKS

    EVENTS --> CLOCK
    ENTITIES --> NET
    NET --> CLOCK
    CLOCK --> ENGINE
    ENGINE <--> STORE
    ENGINE <--> COORD
    ENGINE --> POLICY
    ENGINE --> WRITER
    WRITER --> PROOFS
    ENGINE --> DELIVERY
    DELIVERY <--> STORE
    DELIVERY --> HOOKS
    DELIVERY --> COLD
    DELIVERY --> EVM

    POLICY -.->|Cloud Mode| TANK
    COORD -.->|Cloud Mode| HA_LOCK
    HA_LOCK -.-> TG_HOOK
```

### 3.2 Three Supported Deployment Topologies

| Topology | Who Uses It | Coordinator | Storage | Receipt Mode | Gas & Secrets |
|---|---|---|---|---|---|
| **A. Self-Hosted Solo (`WORKER_MODE=own`)** | Protocol teams running dedicated infra for their own Arkiv entities | `LocalSingleCoordinator` (no claim tx needed) | Embedded SQLite (`better-sqlite3`, WAL mode) | `onchain` (or local + `onchain`) | Team's worker wallet + KMS/env + `TG_TOKEN` / Vault |
| **B. Permissionless Multi-Worker Network (`WORKER_MODE=any`)** | Decentralized / community workers sharing public workload | `OnChainCoordinator` (HRW Rendezvous primary/backup) | Embedded SQLite per worker | `onchain` | Worker's own `$GLM`; strict `PolicyEngine` caps against spam/drain |
| **C. OpenTrigger Cloud Managed HA** | Web3 startups, AI agent platforms, and enterprise teams | `CloudCoordinator` (Redis/Postgres + fencing tokens) | Multi-AZ Postgres + Redis | `signed` (hourly Merkle anchor) or `onchain` | **Prepaid Gas Tank** (`$GLM` + margin); HA stateless Telegram/inbound ingress |

### 3.3 Target Repository Module Layout

```text
src/
  index.ts                 # Public SDK + Schema + Verify + Seal exports
  worker.ts                # Public startWorker() orchestrator entrypoint
  cli.ts                   # CLI: worker, new-key, validate, dry-run, diff, deploy, replay
  network/
    registry.ts            # NetworkConfig presets (rabdi, mainnet, custom)
    transport.ts           # Weighted multi-RPC failover, health scoring, 429 quota tracker
    clock.ts               # Shared BlockClock broadcaster + min-heap deadline scheduler
    query.ts               # SDK 1.0.1 incremental high-water pagination (no .atBlock)
  storage/
    store.ts               # StorageAdapter interface (checkpoints, event index, runs, DLQ)
    sqlite.ts              # Zero-config WAL SQLite adapter (OSS default)
    postgres.ts            # HA Postgres adapter (Cloud / multi-replica)
    lru.ts                 # Bounded LRU + TTL eviction maps
  ingester/
    feed.ts                # Self-healing WS subscription + dead-socket cache eviction
    ingester.ts            # Block-ordered EntityCreated/Updated/Deleted/Extended indexer
    recovery.ts            # Bounded missed-block recovery queue (Pending -> Recovered)
  schema/
    v1.ts                  # Backwards-compatible v1 entity parsers/builders
    v2.ts                  # v2 trg.workflow, trg.monitor, trg.run, trg.waitpoint, trg.receipt, trg.worker
    limits.ts              # Lowercase, u64, 128B string, payload byte checks
    opentrigger-config.ts  # Zod / JSON Schema validator for opentrigger.json
  engine/
    dag.ts                 # Workflow DAG traversal, step state machine, workflow versioning
    expr.ts                # Safe declarative expression AST & template interpolator
    triggers.ts            # 11 Trigger evaluators (expiring, collection, anomaly, heartbeat, schedule, evm)
    flow.ts                # 11 Flow primitives (if/else, switch, wait.*, parallel, batch, digest, cooldown, saga)
    waitpoints.ts          # Arkiv TTL-backed Waitpoint manager (entity match, quorum, EIP-191 approval)
    monitor.ts             # Continuous monitors, sliding windows, severity router, shadow dry-run
  coord/
    interface.ts           # Coordinator interface (acquire, renew, release, fencing token)
    onchain-hrw.ts         # Permissionless OnChainCoordinator with Rendezvous Hashing
    cloud.ts               # Redis / Postgres HA coordinator (zero on-chain claim gas)
  writer/
    writer.ts              # Receipt-verified, nonce-tracked, P0/P1/P2 group-commit Writer
  policy/
    interface.ts           # PolicyEngine (canExecute, onExecuted, reserveGas, settleGas)
    local.ts               # OSS LocalPolicyEngine (own/allowlist/budget caps)
    gas-tank.ts            # Cloud Prepaid Gas Tank interface & double-entry ledger types
  crypto/
    signer.ts              # SignerProvider (env key, AWS KMS, GCP KMS, Turnkey, Vault)
    seal.ts                # Decoupled X25519 SEAL_KEY provider + sealed:v2 AAD encryption
    webhook-sig.ts         # Svix-pattern "{eventId}.{timestamp}.{body}" EIP-191 sign + multi-key verify
  delivery/
    http-client.ts         # DNS-pinned undici.Agent SSRF guard + 20KB read cap + body drain
    webhook.ts             # Custom JSON templates, jittered retry schedule, clamped Retry-After
    circuit-breaker.ts     # Per-endpoint state machine (CLOSED/OPEN/HALF_OPEN)
    dlq.ts                 # Failed delivery store + point-in-time bulk replay
    actions/               # arkiv.*, archive.cold (IPFS/S3/Arweave), telegram, discord, slack, pagerduty, evm.call
  obs/
    logger.ts              # Structured Pino-style JSON logger with secret redaction
    metrics.ts             # Prometheus registry & /metrics endpoint
    health.ts              # /healthz, /readyz, runtime low-$GLM & quota alerting
```

---

## 4. Network, RPC & Event Ingestion Architecture

### 4.1 `NetworkConfig` Registry & Multi-RPC Failover (`src/network/`)

v1 hardcodes `tiramisu`, `BLOCK_SECONDS = 2`, and `0x4400000000000000000000000000000000000044`. When Arkiv upgraded to Rabdi (`7794095`) and moves to Mainnet, every hardcoded constant breaks. v2 introduces an explicit `NetworkConfig`:

```ts
export type WeightedRpcEndpoint = {
  url: string
  wsUrl?: string
  accessKey?: string
  /** Relative routing weight (0-100); dynamically penalized on 429 or 5xx. */
  weight: number
  maxRps?: number
}

export type RecoveryPolicy = {
  enabled: boolean
  /** Do not attempt to replay blocks older than this threshold (protects against huge gaps after weeks offline). */
  maxBlockAge: bigint
  /** Upper bound per recovery pass so live head processing is never starved. */
  maxBlocksPerRun: number
  batchSizeBlocks: bigint
}

export type NetworkConfig = {
  slug: string                       // "arkiv-rabdi" | "arkiv-mainnet" | "arkiv-local"
  chainId: number                    // 7794095 for Rabdi
  rpcUrls: WeightedRpcEndpoint[]
  eventsAddress: Hex                 // 0x4400000000000000000000000000000000000044
  blockTimeMs: number                // e.g. 2000 (updated dynamically from getBlockTiming())
  confirmationBlocks: number         // e.g. 2 blocks against micro-reorgs
  maxLogRangeBlocks: bigint          // node eth_getLogs block span limit (e.g. 10_000n)
  recovery: RecoveryPolicy
}
```

#### Adaptive Transport & Quota Protection
Every HTTP RPC call passes through a weighted transport layer (`src/network/transport.ts`) that preserves v1's core discovery (Arkiv returns `Retry-After: 3217` on `429 QUOTA_EXCEEDED`, which causes viem's built-in retry to hang for 54 minutes — [src/query.ts#L24-L38](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/query.ts#L24-L38)) while adding:
- **Header Inspection:** Reads `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on every response, exposing them via Prometheus metrics and triggering proactive cooldowns before hitting hard `429` walls.
- **Weighted Failover:** If endpoint A returns `429`, `502/503/504`, or times out, endpoint A is placed in temporary exponential cooldown (`30s -> 120s -> 600s` or `Retry-After` if bounded) and traffic immediately fails over to endpoint B without blocking the hot block loop.

### 4.2 Single Shared `BlockClock` Broadcaster

Instead of spawning N parallel `untilBlock()` HTTP polling loops ([src/worker.ts#L347-L353](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L347-L353)), v2 runs **one `BlockClock` instance per `NetworkConfig`**:

1. **Primary Feed:** Subscribes to WebSocket `newHeads` (`followEvents` / `watchBlockNumber`) for sub-second block arrival awareness.
2. **Backup Heartbeat:** A single lightweight `getBlockNumber()` poll runs every `max(blockTimeMs, 2000)ms` only if no `newHeads` event arrived in that interval.
3. **Min-Heap Wakeup Queue:** Rules, scheduled crons, and `wait.blocks` waitpoints register `{ targetBlock, callback }` entries into an in-memory binary min-heap (`O(log N)` insert/pop). When `head` advances, `BlockClock` pops and dispatches only entries with `targetBlock <= head` (plus `claimTargetBlock = deadline - claimLeadBlocks`).
4. **Dynamic Block Timing Calibration:** Refreshes `getBlockTiming()` every 60s and updates `blockTimeMs` smoothly so `claimSeconds` -> `claimBlocks` calculations stay accurate across networks.

### 4.3 Continuous Event Ingester & Bounded Missed-Block Recovery

To destroy the v1 `wasDeleted()` RPC bomb (`130 eth_getLogs` calls at fire time) AND fix the v1 fake restart resume ([src/worker.ts#L542-L499](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L542-L499)), v2 introduces a two-track block pipeline:

```mermaid
flowchart LR
    WS["WS Entity Events + Confirmed Poll"] -->|"Safe head = head - confirmationBlocks"| HOT["Hot Ingester"]
    HOT -->|"Checkpoint gap detected"| GAP{"Gap > 0?"}
    GAP -->|No| IDX[("Local Storage Index: targets, entities, deletions")]
    GAP -->|"Yes: queue missed ranges"| REC["Recovery Queue: Pending -> Recovering -> Recovered"]
    REC -->|"Bounded: maxBlocksPerRun & maxBlockAge"| LOGS["Batch eth_getLogs (all 5 Arkiv events)"]
    LOGS --> IDX
    HOT -->|"Real-time events"| IDX
```

**Why this cuts RPC load by > 95%:**
1. **Single Unfiltered Block Sweep:** The Hot Ingester fetches all Arkiv entity logs across `[safeCheckpoint + 1, confirmedHead]` in **one `eth_getLogs` call per pass** (filtering only by `ARKIV_EVENTS_ADDRESS`, decoding `EntityCreated`, `EntityUpdated`, `EntityDeleted`, `EntityExpiryExtended`, `EntityTransferred`).
2. **O(1) Deletion & Expiry Lookup:** Every observed `EntityDeleted(entityKey)` writes `{ entityKey, deletedAtBlock, txHash }` to SQLite/Postgres (indexed by `entityKey`, pruned after `entityRetentionDays`). When a trigger confirms expiry, `wasDeleted()` executes a **single 0.2 ms local DB read** — zero RPC calls inside the claim lease!
3. **Bounded Recovery State Machine (inspired by OZ Monitor):**
   - If the worker restarts after 2 hours offline (`gap = 3,600` blocks), it does NOT block startup or exhaust quota trying to scan all history at once.
   - `recovery` slices the gap into `Pending` chunks (e.g., `100` blocks each), drops chunks older than `recovery.maxBlockAge`, and drains at most `recovery.maxBlocksPerRun` blocks per background tick **while the Hot Ingester simultaneously protects live deadlines**.
   - On `SIGINT`/`SIGTERM`, an in-flight chunk transitions back to `Pending` rather than `Failed` so graceful restarts never consume retries or silently skip blocks.

### 4.4 SDK 1.0.1 Query Compatibility & Memory-Bounded Caching

- **Cursor-Based Incremental Loading (No `.atBlock()`):** Rules/workflows/monitors load at startup in bounded pages (`limit(200)`), then subscribe to `EntityCreated`/`EntityUpdated`/`EntityDeleted` events to refresh *only touched entity keys* via `getEntity` batches, plus a low-frequency 10-minute reconciliation sweep. Receipt lookups use `gte("firedat", u64(watermark - margin))` combined with an idempotent local `done` cache.
- **Bounded Memory Lifecycle:** All v1 unbounded structures become strict **LRU + TTL caches**:
  - `doneCache`: LRU capped at `50_000` entries; entries evicted once `rule.expiresAt < head` or `ttl > 24h` (falls back cleanly to `StorageAdapter` receipt table on cache miss).
  - `targetCache`: LRU capped at `100_000` watched targets; entries deleted upon expiry confirmation or `EntityDeleted` ingestion.
  - `backoffCache`: Min-heap/map automatically purged when `head > backoffUntil`.
  - SDK `watch()` sets (`seenReceipts`, `seenRules`): bounded ring buffer of `10_000` keys.

---

## 5. On-Chain Protocol Schema v2 (`src/schema/`)

Protocol Schema v2 extends v1's simple single-action entity model into full DAG workflows, continuous monitors, durable runs, Arkiv-TTL waitpoints, and decoupled sealing keys while remaining **100% backwards compatible with `v=1` `trg.rule` entities**.

### 5.1 Arkiv Attribute & Payload Rules

All entities written by the SDK, GitOps CLI, or Worker pass `checkAttributes()` before signing:

- **Attribute Names:** Strictly lowercase `^[a-z][a-z0-9._-]*$` (`<= MAX_NAME_BYTES`), e.g., `fireat`, `nextrun`, `rulecreator`, `sealkeyver`, `runid`.
- **Numeric Types:** Every attribute compared in range queries (`gte`, `lte`) MUST use `u64(...)` (returned by Arkiv as `bigint`). Version tags and boolean flags (`v`, `ver`, `paused`, `shadow`) use `i32(...)` (`1` or `0` for booleans so positive equality `eq("paused", i32(0))` works without `ne`/`not`, which Rabdi removed).
- **Indexed vs Payload Split:** Only fields queried by workers or dashboards belong in `attributes` (`<= MAX_STRING_BYTES` = 128 B). DAG graphs, filters, custom webhook headers, sealed URLs/chats, and step outputs live in `payload` (`application/json`).
- **Payload Budget & Determinism:** All payloads target `< 32 KB` serialized JSON, checked strictly before submission.

### 5.2 Complete Entity Type Catalog (`TYPES`)

| `type` Attribute | Purpose | Typical Lifetime (TTL) | Primary Query Pattern |
|---|---|---|---|
| `trg.rule` (`v=1`) | Legacy v1 single-step rule (supported indefinitely) | `deadline + 7d` | `type="trg.rule"`, `app`, `creator` |
| `trg.workflow` (`v=2`) | Multi-step DAG definition & versioned graph | Long-lived (e.g., `90d-365d` or `until` + grace) | `type="trg.workflow"`, `paused=0`, `app`, `worker` |
| `trg.monitor` (`v=2`) | Continuous watcher (collection/anomaly/heartbeat/wallet) | Long-lived (extendable by monitor itself) | `type="trg.monitor"`, `paused=0`, `severity` |
| `trg.run` (`v=2`) | Execution instance for one workflow trigger firing | `retentionDays` (default `30d`) | `type="trg.run"`, `workflow`, `status`, `creator` |
| `trg.waitpoint` (`v=2`) | Durable pause token where **Arkiv TTL IS the timeout** | Exact `timeoutBlocks` | `type="trg.waitpoint"`, `runid`, `kind`, `status` |
| `trg.claim` (`v=1\|2`) | Decentralized lease (only written in `OnChainCoordinator`) | `60s` (`LIFETIMES.claimSeconds`) | `type="trg.claim"`, `targetkey` (`in(...)` batch) |
| `trg.receipt` (`v=1\|2`) | Immutable verifiable execution proof (`onchain` mode) | `30d` (`receiptDays`) | `type="trg.receipt"`, `workflow`, `runid`, `firedat >= u64` |
| `trg.worker` (`v=2`) | Live worker heartbeat + decoupled sealing key | `300s` (renewed every `60s`) | `type="trg.worker"`, `operator`, `mode` |

### 5.3 Entity Attribute & Payload Specifications

#### A. `trg.workflow` (`v=2`)
```ts
// Indexed Attributes (all lowercase, <= MAX_ATTRIBUTES)
{
  type: str("trg.workflow"),
  v: i32(2),
  ver: i32(workflow.version),       // Monotonic workflow revision; in-flight runs pin to the version they started on
  app: str(workflow.app),
  slug: str(workflow.slug),         // <= 128B URL-safe identifier for GitOps diffing
  trigkind: str(workflow.trigger.kind), // "entity.expiring" | "collection.expiring" | "schedule.recurring" | ...
  target: str(targetKeyLower),      // Optional: 0x64 target key for single-entity triggers
  fireat: u64(nextDeadlineBlock),   // Optional: indexed next deadline for block/cron triggers
  worker: str(workerOrAny),         // "any" or worker 0x40 address
  paused: i32(workflow.paused ? 1 : 0),
  shadow: i32(workflow.shadow ? 1 : 0),
  receiptmode: str(workflow.receiptMode ?? "onchain"), // "onchain" | "signed"
}

// Payload (application/json)
export type WorkflowDefinitionV2 = {
  name: string
  description?: string
  version: number
  trigger: TriggerSpec
  entryStepId: string
  steps: Record<string, WorkflowStep>
  guardrails?: {
    maxRuns?: number                // Stop after N executions
    maxSpendGlm?: string            // Hard cumulative GLM ceiling
    cooldownSec?: number            // Minimum spacing between runs
    dedupeKeyExpr?: string          // Expression evaluated to drop duplicate events
    concurrencyLimit?: number       // Max concurrent active runs for this workflow
  }
  onFailGlobal?: string             // Optional global compensation step ID
  source: "sdk" | "dashboard" | "cli" | "mcp"
}
```

#### B. `trg.monitor` (`v=2`)
```ts
// Indexed Attributes
{
  type: str("trg.monitor"),
  v: i32(2),
  app: str(m.app),
  slug: str(m.slug),
  kind: str(m.watch.kind),          // "collection.expiring" | "anomaly" | "heartbeat" | "wallet" | "quota" | "evm"
  severity: str(m.severity),        // "info" | "warning" | "critical"
  paused: i32(m.paused ? 1 : 0),
  shadow: i32(m.shadow ? 1 : 0),
  worker: str(workerOrAny),
  nextcheck: u64(nextCheckBlock),   // Used for heartbeat / polling / recurring monitors
}
// Payload holds WatchSpec, MatchExpression[], AlertRouting, Cooldown/Digest config, and Actions/WorkflowRef.
```

#### C. `trg.run` (`v=2`) & `trg.waitpoint` (`v=2`) — Waitpoints Powered by Arkiv TTL
A core architectural breakthrough of OpenTrigger v2 is using **Arkiv entity expiration directly as a durable waitpoint timer**:
- When a `trg.run` reaches a `wait.entity`, `wait.quorum`, `wait.approval`, or `wait.blocks` step, the worker writes a `trg.waitpoint` entity whose `$expiresAt` equals `currentBlock + timeoutBlocks`.
- Because Arkiv automatically hides expired entities without requiring cron sweeps, **the chain itself garbage-collects timed-out waitpoints**.
- If the matching condition arrives before expiry (e.g., an entity matches `where`, M-of-N approvals sign, or target block arrives), the worker completes the waitpoint and advances `trg.run` to `onMatch`.
- If `waitpoint.$expiresAt` passes with no match, the worker's `BlockClock` wakes up at `expiresAt`, confirms absence, and transitions `trg.run` cleanly to `onTimeout` (or compensation).

```ts
// trg.waitpoint Indexed Attributes
{
  type: str("trg.waitpoint"),
  v: i32(2),
  runid: str(runKeyLower),
  workflow: str(workflowKeyLower),
  stepid: str(stepId),
  kind: str(waitKind),              // "blocks" | "entity" | "quorum" | "approval" | "webhook"
  status: str("waiting"),           // "waiting" | "resolved" | "timed_out" | "cancelled"
  target: str(optionalTargetLower),
  worker: str(assignedWorker),
}
// expires: ExpirationTime.atBlock(currentBlock + timeoutBlocks)

// trg.receipt v2 Indexed Attributes
{
  type: str("trg.receipt"),
  v: i32(2),
  workflow: str(workflowKeyLower),  // Replaces/aliases v1 `rule` for unified queries
  rulecreator: str(creatorLower),
  runid: str(runKeyLower),
  stepid: str(stepId),
  action: str(actionName),
  status: str(status),              // "ok" | "failed" | "skipped" | "shadow" | "timed_out" | "compensated"
  source: str(triggerSource),       // "sdk" | "dashboard" | "cli" | "mcp" | "schedule" | "event"
  deadline: u64(deadlineBlock),
  firedat: u64(firedBlock),
}
```

#### D. `trg.worker` (`v=2`) — Decoupled Sealing Key & Capability Advertisement
```ts
// Indexed Attributes
{
  type: str("trg.worker"),
  v: i32(2),
  version: str(WORKER_VERSION),
  mode: str(mode),                  // "any" | "own"
  lastblock: u64(stats.lastBlock),
  sealkeyver: i32(sealKeyVersion),  // Supports zero-downtime X25519 key rotation
  actions: str(capabilities.join(",")), // <= 128B comma-separated active capability flags
  operator: str(operatorLower),     // Optional linked cold/admin wallet
}
// Payload: { operatorSig, sealKey, previousSealKeys?: { ver, sealKey }[], networks: string[], coordMode }
```

### 5.4 Backwards Compatibility (`v=1` -> `v=2`)

- Workers run **dual parsers** (`parseWorkflowOrRule`): every `v=1` `trg.rule` is losslessly normalized in memory into a 1-step `WorkflowDefinitionV2` (`version: 1`, single action step, `receiptMode: "onchain"`).
- Existing v1 receipts written with `rule` attribute remain queryable alongside v2 receipts (`workflow` + `runid`).
- `operatorMessage(worker)` stays byte-for-byte identical (`"I operate Arkiv Triggers worker ${worker.toLowerCase()}"`) so existing `OPERATOR_SIG` hardware-wallet proofs remain valid without re-signing.

---

## 6. Complete Workflow & Trigger Primitive Engine

Serious Web3 automation requires far more than `expire -> webhook` or simple `IF/ELSE`. v2 models every automation as a **typed, acyclic execution graph (DAG)** with bounded loops (`batch.map` only — never arbitrary `while`/`goto` jumps) and step-level idempotency.

### 6.1 Trigger Primitives (13 Variants)

| Trigger Kind | Semantics & Evaluation Path | Primary Use Case |
|---|---|---|
| `entity.expiring` | Fires `offsetBlocks` before a known `target` entity's `$expiresAt` | Single-record lease renewal, pre-expiry alert |
| `collection.expiring` | Continuously evaluates an Arkiv query (`where` + `createdBy`) for any entity with `$expiresAt - head <= leadBlocks` | Auto-renewing a protocol's entire session/Oracle dataset |
| `entity.created` | Fires immediately when an indexed `EntityCreated` matches `where` filter | Audit trail, onboarding, instant indexing webhook |
| `entity.updated` | Fires when `EntityUpdated` / `Patch` changes matching attribute or payload field | Price/config change alerts, state machine advances |
| `entity.deleted` | Fires on explicit `EntityDeleted` log (distinct from expiry) | Tombstone cleanup, security delete audit |
| `entity.transferred` | Fires on `EntityTransferred` ownership change | Ownership handover, DAO control transfer alerts |
| `schedule.block` | One-shot execution at exact `fireAt` block (minus optional offset) | Token unlock / governance cutoff execution |
| `schedule.recurring` | Cron expression or `everyBlocks` interval with `nextrun` monotonic cursor | Periodic keeper jobs, daily telemetry digests |
| `monitor.anomaly` | Sliding window count/aggregation over indexed events (`count > N` within `W` blocks) | Sudden deletion spikes, mass expiry failures, spam floods |
| `monitor.heartbeat` | Fires when no matching entity mutation/creation occurs within `expectedWithinBlocks` | **Dead-man's switch** for silent bots, AI agents, or relayers |
| `monitor.wallet` | Watches `$GLM` balance on configured addresses against `minBalanceGlm` threshold | Low-gas pager alerts before worker or protocol funds hit zero |
| `evm.event` | Watches configured EVM L2 contract log topic/args via `viem` log poller | Bridging Base/Arbitrum DAO/DeFi events into Arkiv actions |
| `webhook.inbound` | Signed HTTPS trigger endpoint (Cloud ingress or self-hosted HTTP listener) | External CI/CD or backend systems kicking off durable Arkiv flows |

### 6.2 Flow Control Primitives (11 Variants Beyond `IF/ELSE`)

Every workflow step implements a common base envelope (`id`, `name`, `retryPolicy`, `timeoutMs`, `onFail`) and branches deterministically:

1. **`condition` (`IF / ELSE`):** Evaluates a declarative array/tree of `ExprPredicate`s (`all` / `any` / `not`) over `{ trigger, entity, steps, env }`; routes to `thenStep` or `elseStep`.
2. **`switch`:** Multi-way routing on an evaluated key (`cases: Record<string, string>`, `defaultStep`), removing deeply nested `IF/ELSE` ladders.
3. **`wait.blocks` / `wait.until`:** Suspends execution until `currentBlock + blocks` or a specific UTC timestamp (`toBlock`), freeing worker memory cleanly across restarts.
4. **`wait.entity` (Arkiv TTL Waitpoint):** Suspends `trg.run` until target entity matches `where` predicate (`onMatch`) OR the waitpoint expires after `timeoutBlocks` (`onTimeout`). Example: *Extend staging entity -> wait up to 100 blocks for indexer health entity to report `synced = true` -> alert PagerDuty on timeout*.
5. **`wait.quorum` (M-of-N Gate):** Waits until `>= required` distinct entities matching a query (or N valid signatures from `signers[]`) exist before `timeoutBlocks`. Example: *2-of-3 oracle nodes publish confirmation entities before executing L2 rebalance*.
6. **`wait.approval` (Human-in-the-Loop EIP-191 / EIP-712 Gate):** Creates a `trg.waitpoint` and sends an action URL / Telegram inline link containing a typed approval payload (`runId`, `stepId`, `actionSummary`, `nonce`, `deadline`). Execution resumes only upon receiving a verified EIP-191/EIP-712 signature from `approvers[]`.
7. **`parallel` (Fan-Out / Fan-In):** Launches `branches: string[][]` concurrently with configurable join policy: `join: "all" | "any" | "settled"` and `failFast: boolean`.
8. **`batch.map` (Collection Fan-Out):** Iterates over a bounded array (e.g., expiring entities from `collection.expiring`, capped at `maxItems = 100`) with `concurrency` (e.g., `5`) and per-item step execution, reporting aggregated `{ succeeded, failed, skipped }`.
9. **`debounce` / `digest`:** Buffers matching high-frequency trigger events into `StorageAdapter` over a `windowSec` (or `windowBlocks`), then flushes **one summarized payload** (`count`, `sampleItems`, `firstAt`, `lastAt`) downstream — preventing Telegram/Discord flood bans.
10. **`cooldown` / `dedupe`:** Suppresses re-execution if the evaluated `dedupeKeyExpr` executed within `windowSec`. Used inside monitors to guarantee *"alert at most once per 15 minutes per failing entity."*
11. **`try` / `compensate` (Saga Rollback):** Pairs a forward step sequence with explicit `compensateStepId` handlers executed in reverse order on failure. Example: *If `arkiv.extend` succeeds but downstream `webhook.http` fails permanently after retries, run compensating alert/patch step and mark run `compensated`.*

### 6.3 Action Primitives (11 Variants)

| Action Kind | Behavior & Production Safeguards |
|---|---|
| `arkiv.extend` | Extends `$expiresAt` with `mode: "additive" \| "fromNow"` (default `"additive"` fixing v1's `fromDays` reset bug!), guarded by `maxExtendDays` and `SpendBudget`. Checks target owner/permissionless flag gracefully. |
| `arkiv.create` | Creates an Arkiv entity with interpolated attributes/payload and explicit TTL; idempotent via deterministic `clientRequestId` attribute inside same run. |
| `arkiv.patch` | Patches attributes/payload on a worker-owned or permissioned entity. |
| `arkiv.delete` | Deletes an entity cleanly (with audit receipt). |
| `arkiv.receipt` | Records a standalone verifiable proof on Arkiv (`onchain` or `signed`). |
| `archive.cold` | **Pre-Expiry Cold Archival:** Reads entity bytes + metadata before expiration, uploads snapshot (JSON/CBOR + SHA-256 checksum) to **IPFS (Pinata/Web3.Storage), S3/R2, or Arweave**, and records the immutable `cid` / `uri` + `sha256` inside `trg.receipt`. |
| `webhook.http` | Signed HTTP `POST`/`PUT` with **custom JSON body templates**, optional **sealed URL** (protecting Slack/Discord/PagerDuty secret URLs), optional **sealed custom headers** (`Authorization: Bearer ...`), DNS-pinned SSRF protection, and Svix retry/DLQ backing. |
| `notify.telegram` | Sends Markdown/plain alerts using operator `TG_TOKEN` and `sealed:v2:` chat IDs via rate-limited Bot API queue. |
| `notify.discord` / `notify.slack` | First-class formatted embed/Block Kit actions over sealed webhook URLs (auto-mapped onto `webhook.http` transport with provider-specific 429 header handling). |
| `notify.pagerduty` | Events API v2 (`trigger` / `acknowledge` / `resolve`) mapped from monitor severity + run resolution. |
| `evm.call` | Submits a gas-abstracted contract call on Base/Arbitrum/Optimism via configured relayer / Safe module (optional `own` / Cloud Dedicated tier), recording EVM `txHash` in receipt. |
| `workflow.trigger` | Invokes a child `trg.workflow` passing `input` payload; enforces strict `depth <= 3` cycle/recursion protection (`parentRunId` lineage). |

### 6.4 Durable Run & Waitpoint State Machine

```mermaid
stateDiagram-v2
    [*] --> QUEUED: "Trigger or Recovery enqueues run"
    QUEUED --> EXECUTING: "Coordinator acquires lease + Policy approves"
    EXECUTING --> EXECUTING: "Step succeeds -> advance DAG cursor"
    EXECUTING --> WAITING_WAITPOINT: "Hit wait.entity / wait.quorum / wait.approval / wait.blocks"
    WAITING_WAITPOINT --> RESUMING: "Condition matched or deadline reached"
    WAITING_WAITPOINT --> TIMED_OUT: "trg.waitpoint TTL expired (no onTimeout branch)"
    RESUMING --> EXECUTING: "Route to onMatch or onTimeout step"
    EXECUTING --> RETRYING: "Transient error & attempts left"
    RETRYING --> EXECUTING: "Backoff elapsed"
    EXECUTING --> COMPENSATING: "Step failed permanently & onFail defined"
    RETRYING --> COMPENSATING: "Retries exhausted & onFail defined"
    COMPENSATING --> COMPENSATED: "Compensation steps succeeded"
    COMPENSATING --> FAILED: "Compensation failed"
    EXECUTING --> COMPLETED: "Terminal step reached"
    EXECUTING --> SKIPPED: "Target deleted / deduped / shadow suppressed"
    COMPLETED --> [*]
    COMPENSATED --> [*]
    FAILED --> [*]
    TIMED_OUT --> [*]
    SKIPPED --> [*]
```

### 6.5 Safe Declarative Expression & Template Engine (`src/engine/expr.ts`)

Because arbitrary `eval` / `new Function` is strictly banned on shared workers, v2 compiles conditions and JSON templates using a tiny, zero-dependency, deterministic AST interpreter:

- **Supported Expression Operators:** `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `contains`, `startsWith`, `matches` (bounded ReDoS-safe RE2 or timeout-free regex subset `maxLength: 128`, no nested quantifiers), `exists`, plus boolean combinators `and`, `or`, `not`.
- **Safe Path Lookup:** Dot-path resolver with prototype-pollution protection (`__proto__`, `constructor`, `prototype` explicitly rejected) over frozen context objects:
  - `{{trigger.entity.key}}`, `{{trigger.entity.expiresAt}}`, `{{trigger.entity.attributes.tier}}`, `{{trigger.entity.payload.status}}`
  - `{{trigger.block}}`, `{{trigger.time}}`, `{{trigger.severity}}`
  - `{{workflow.key}}`, `{{workflow.name}}`, `{{run.id}}`, `{{steps.<stepId>.output.<field>}}`
- **Hard Execution Bounds:** Max AST depth = `10`, max node evaluations per run step = `256`, max template output bytes = `32_768`.

---

## 7. First-Class Monitoring Engine & GitOps (`opentrigger.json`)

Protocol teams treat monitoring and alerts as **code reviewed in PRs**, not clicks in a browser dashboard. Adopting OpenZeppelin Monitor's clean separation of concerns (`networks`, `destinations`, `monitors`, `workflows`, `guardrails`), OpenTrigger v2 defines a single repository config file: `opentrigger.json`.

### 7.1 Complete `opentrigger.json` Schema Example

```json
{
  "$schema": "https://opentrigger.xyz/schema/v2.json",
  "version": 2,
  "app": "my-protocol-prod",
  "networks": {
    "arkiv-rabdi": {
      "chainId": 7794095,
      "rpcUrls": [
        { "url": { "type": "env", "value": "ARKIV_RPC_PRIMARY" }, "weight": 80 },
        { "url": { "type": "env", "value": "ARKIV_RPC_FALLBACK" }, "weight": 20 }
      ],
      "wsUrl": { "type": "env", "value": "ARKIV_WS_URL" },
      "blockTimeMs": 2000,
      "confirmationBlocks": 2,
      "recovery": { "enabled": true, "maxBlockAge": 2000, "maxBlocksPerRun": 50 }
    }
  },
  "destinations": {
    "ops-discord": {
      "type": "webhook.http",
      "url": { "type": "sealed", "worker": "0xWorker...", "value": "sealed:v2:..." },
      "payloadTemplate": "{\"content\":\"[{{monitor.severity}}] {{monitor.name}} — {{trigger.entity.key}}\"}",
      "retryPolicy": { "scheduleSec": [5, 60, 300, 1800], "disableAfterHours": 72 }
    },
    "oncall-pagerduty": {
      "type": "notify.pagerduty",
      "routingKey": { "type": "env", "value": "PD_ROUTING_KEY" }
    },
    "cold-s3": {
      "type": "archive.cold",
      "provider": "s3",
      "bucket": "protocol-arkiv-archives",
      "prefix": "rabdi/"
    }
  },
  "monitors": [
    {
      "slug": "core-oracle-keepalive",
      "name": "Core Oracle Session Keep-Alive & Cold Backup",
      "network": "arkiv-rabdi",
      "severity": "critical",
      "paused": false,
      "shadow": false,
      "watch": {
        "kind": "collection.expiring",
        "where": "app = 'oracle-net' AND tier = 'core'",
        "leadBlocks": 1800
      },
      "where": [{ "path": "trigger.entity.payload.autoRenew", "op": "eq", "value": true }],
      "cooldownSec": 300,
      "workflowRef": "renew-and-archive-workflow"
    },
    {
      "slug": "deletion-spike-anomaly",
      "name": "Abnormal Deletion Burst",
      "network": "arkiv-rabdi",
      "severity": "warning",
      "watch": {
        "kind": "monitor.anomaly",
        "event": "EntityDeleted",
        "where": "app = 'oracle-net'",
        "threshold": 25,
        "windowBlocks": 150
      },
      "digest": { "windowSec": 60, "maxBatch": 100 },
      "notify": ["ops-discord"]
    },
    {
      "slug": "indexer-deadman-switch",
      "name": "Indexer Heartbeat Liveness",
      "network": "arkiv-rabdi",
      "severity": "critical",
      "watch": {
        "kind": "monitor.heartbeat",
        "where": "app = 'oracle-net' AND kind = 'indexer-pulse'",
        "expectedWithinBlocks": 300
      },
      "notify": ["ops-discord", "oncall-pagerduty"]
    },
    {
      "slug": "relayer-low-glm",
      "name": "Relayer Wallet Low GLM Balance",
      "network": "arkiv-rabdi",
      "severity": "warning",
      "watch": {
        "kind": "monitor.wallet",
        "addresses": ["0xRelayerAddress..."],
        "minBalanceGlm": "0.50",
        "checkEveryBlocks": 150
      },
      "cooldownSec": 3600,
      "notify": ["ops-discord"]
    }
  ],
  "workflows": [
    {
      "slug": "renew-and-archive-workflow",
      "name": "Snapshot -> Extend -> Alert if Failed",
      "entryStepId": "snapshot",
      "guardrails": { "maxRuns": 500, "maxSpendGlm": "5.0", "concurrencyLimit": 10 },
      "steps": {
        "snapshot": {
          "kind": "action",
          "action": "archive.cold",
          "destination": "cold-s3",
          "next": "renew"
        },
        "renew": {
          "kind": "action",
          "action": "arkiv.extend",
          "params": { "mode": "additive", "days": 30 },
          "onFail": "page-oncall"
        },
        "page-oncall": {
          "kind": "action",
          "action": "notify.pagerduty",
          "destination": "oncall-pagerduty"
        }
      }
    }
  ]
}
```

### 7.2 Typed `SecretRef` Resolution

To enforce zero secrets on Arkiv:
- `{ "type": "env", "value": "VAR_NAME" }`: Valid **only** when executing locally (`WORKER_MODE=own` / self-hosted daemon). `npx arkiv-triggers deploy` refuses to push an entity onto public Arkiv containing `"env"` references targeted at remote shared workers.
- `{ "type": "sealed", "worker": "0x...", "value": "sealed:v2:..." }`: Safe to publish inside public `trg.workflow` / `trg.monitor` entities; decrypted exclusively by the designated worker's `SealKeyProvider`.
- `{ "type": "vault", "path": "secret/data/opentrigger#slack_url" }`: Resolved dynamically by enterprise/self-hosted KMS/Vault adapters at startup or TTL refresh.

### 7.3 GitOps CLI Lifecycle & `shadow: true` Mode

| CLI Command | Purpose |
|---|---|
| `npx arkiv-triggers validate` | Offline schema, attribute-limit, expression-AST, and plaintext-secret lint check (CI PR gate). |
| `npx arkiv-triggers dry-run --from-block X --to-block Y` | Replays historical Rabdi/Mainnet blocks locally against `opentrigger.json`, printing matched monitors, evaluated branches, and estimated `$GLM` gas without touching chain or webhooks. |
| `npx arkiv-triggers diff` | Compares `opentrigger.json` slugs against live `trg.monitor` / `trg.workflow` entities owned by the operator wallet (shows create / update / pause diff). |
| `npx arkiv-triggers deploy` | Atomically deploys changes via `executeBatch`, bumping `ver` cleanly while preserving in-flight `trg.run` snapshots. |
| `npx arkiv-triggers pause <slug>` / `resume <slug>` | Flips `paused=1/0` via entity patch without losing workflow key or receipt history. |
| `npx arkiv-triggers replay --since <iso> --until <iso> [--workflow <key>]` | Replays failed deliveries from DLQ/storage marked `triggerType: "manual"`. |

**Shadow Dry-Run Mode (`shadow: true`):** When deploying a new monitor or risky `arkiv.extend` rule in production, setting `shadow: true` executes full block indexing, trigger matching, and expression branching, writes `status: "shadow"` receipts (or structured shadow logs) recording *"what WOULD have executed"*, and suppresses all side effects (`extend`, `webhook`, `telegram`, `evm.call`).

---

## 8. Distributed Coordination, Idempotency & Receipt-Verified Writer

### 8.1 Pluggable `Coordinator` Interface (`src/coord/`)

v1 hardcodes Arkiv entity-based claims (`trg.claim`) for every execution, paying on-chain gas for claims even inside a self-hosted 1-worker setup or a managed multi-replica cluster, while scanning the entire chain's live claims via `liveClaims()`. v2 extracts coordination behind a narrow interface:

```ts
export type Lease = {
  workflowKey: Hex
  runId: string
  epoch: bigint                     // Epoch/deadline block
  workerId: string
  fencingToken: bigint              // Strictly monotonic token passed to downstream DB writes & receipts
  leaseExpiresAtMs: number
  claimEntityKey?: Hex              // Present only in OnChainCoordinator
}

export interface Coordinator {
  acquire(candidates: TriggerCandidate[], head: bigint): Promise<Lease[]>
  renew(lease: Lease): Promise<Lease | undefined>
  release(lease: Lease): Promise<void>
}
```

#### Three Coordinator Implementations

1. **`LocalSingleCoordinator` (`WORKER_MODE=own`, single process):** Immediate zero-gas local lease (`fencingToken = monotonic++`) backed by SQLite lock table to prevent split-brain across accidental duplicate processes sharing the same SQLite path.
2. **`OnChainCoordinator` (`WORKER_MODE=any`, permissionless multi-worker network):**
   - **Rendezvous Hashing (HRW) Primary/Backup Slot Selection:** Given the live set of online workers from `trg.worker` (`W = [w1, w2, ...]` meeting capability requirements), each candidate computes deterministic rank:
     `score(worker, key, epoch) = keccak256(encodePacked(worker, key, epoch))`
   - **Staggered Claim Windows:** The highest-ranked worker (`rank 0`, Primary) submits its `trg.claim` at `deadline - 8` blocks. The backup worker (`rank 1`) **waits silently** until `deadline - 3` blocks; it only submits a claim if no valid primary claim exists in scoped `in("rule", batchKeys)` query results.
   - **Result:** Cuts redundant on-chain contention gas by **> 90%** while preserving deterministic `claimWinner` tie-breaking (`earliest $createdAt`, then lowest `entityKey`) and multi-worker fault tolerance.
   - **Scoped Claim Queries:** Queries ONLY active contender keys (`in("rule", chunkOf20Keys)`) instead of downloading every claim on Arkiv.
3. **`CloudCoordinator` (OpenTrigger Cloud Managed HA Cluster):**
   - Uses PostgreSQL `SELECT ... FOR UPDATE SKIP LOCKED` / advisory locks + Redis Redlock (`SET key token NX PX 45000`) with a monotonic `fencing_token`.
   - **Zero on-chain claim gas** (cuts total Cloud gas spend by ~50%), sub-10ms lock acquisition, instant lease expiry on pod crash, and zero polling delay.

### 8.2 Receipt-Verified Nonce-Safe `Writer` v2 (`src/writer/writer.ts`)

The v1 `Writer` had two fatal production risks ([src/worker.ts#L119-L165](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L119-L165)): synchronous microtask pumping prevented cross-tick coalescing, and catching an `executeBatch` timeout immediately retried each job individually — **causing double writes if the batch actually landed on-chain**.

```mermaid
sequenceDiagram
    participant E as Execution Engine
    participant W as Writer Queue (P0 / P1 / P2)
    participant RPC as Arkiv RPC & Mempool
    participant S as Local Checkpoint Store

    E->>W: submit(P0: receipt, P1: run, P2: heartbeat)
    Note over W: Coalesce 150ms or until MAX_BATCH_WRITES (60)
    W->>S: Persist pending batch + assigned nonce
    W->>W: Pre-compute signed rawTx and txHash
    W->>RPC: eth_sendRawTransaction(signedTx)
    alt Timeout or 5xx RPC error
        W->>RPC: eth_getTransactionReceipt(txHash)
        alt Receipt found (mined!)
            RPC-->>W: Receipt confirmed -> resolve jobs (ZERO duplicate retry)
        else Receipt missing, check pending nonce
            W->>RPC: eth_getTransactionCount(me, "pending")
            alt Nonce stuck in mempool
                W->>RPC: RBF replacement tx (same nonce, +15% gas)
            else Never entered mempool
                W->>W: Re-simulate batch -> bisect only offending item if revert
            end
        end
    else Confirmed receipt
        RPC-->>W: createdEntities[] -> resolve jobs -> delete pending batch
    end
```

Key v2 `Writer` invariants:
- **Priority Lanes (`P0 > P1 > P2`):** `P0` = claim lease extensions & receipts; `P1` = `arkiv.extend`, `trg.waitpoint`, `trg.run` transitions; `P2` = speculative claims & heartbeats.
- **Explicit Local Nonce Manager:** Fetches `getTransactionCount("latest")` on boot, increments locally per confirmed tx, reconciles drift automatically via `pending` nonce checks.
- **Per-Item Error Bisection (Safe):** If a batch transaction **explicitly reverts before inclusion** (or RPC returns an execution revert, never on network timeout), `Writer` runs binary bisection or pre-simulation to drop ONLY the malformed write (e.g., an already-expired target in `arkiv.extend`) rather than blindingly re-sending an ambiguous timeout.
- **Decoupled Receipt Flushing (Zero Head-of-Line Blocking):** As soon as individual rule/step executions complete inside `fireAt`, each finished outcome pushes immediately to `P0` with the 150ms coalescing window — a slow 25s webhook never delays receipts for fast neighbors.

### 8.3 Fair Multi-Tenant Scheduling & End-to-End Idempotency

- **Weighted Fair Queuing (WFQ):** Instead of `for (const rule of open) if (due.length >= MAX_BATCH) break` (where one user publishing 500 rules at block `N` starves everyone else), due candidates pass through a **deficit round-robin queue partitioned by `creator` (or `tenantId`)** with per-tenant `concurrencyLimit` (default `10`).
- **Deterministic Hierarchical Idempotency Keys:** Every workflow step computes:
  `idempotencyKey = keccak256(encodePacked(workflowKey, runId, stepId, attemptEpoch))`
  This exact key travels as:
  1. `x-trg-event` on outbound HTTP webhooks,
  2. `idempotencyKey` in `StorageAdapter` step deduplication table,
  3. `runid` + `stepid` inside `trg.receipt`,
  4. `requestId` for external EVM relayer / cold storage uploads.

---

## 9. Hardened Webhook, Delivery & DLQ Subsystem (Svix-Grade)

### 9.1 Replay-Safe Signing & Key Rotation (`src/crypto/webhook-sig.ts`)

Upgrading [src/webhook.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/webhook.ts) with Svix's battle-tested verification protocol:

#### Outbound Headers
| Header | Format | Purpose |
|---|---|---|
| `x-trg-event` | `0x...` (32-byte keccak256) | Stable across all retries & manual DLQ replays |
| `x-trg-timestamp` | Unix integer seconds (string) | Blocks replay attacks outside receiver tolerance |
| `x-trg-sig` | `v2,<sigHex>` (space-separated if rotating) | EIP-191 signature over canonical string |
| `x-trg-worker` | `0x...` (worker address) | Identifies signing worker |
| `x-trg-workflow` | `0x...` (workflow/rule key) | Originating entity key |
| `x-trg-run` / `x-trg-step` | string IDs | Traceability back to Studio Run Timeline |

#### Canonical Signed Payload (v2)
$$\text{signedMessage} = \text{`\$\{eventId\}.\$\{timestamp\}.\$\{rawBody\}`}$$

Why v2 matters: in v1, signing only `rawBody` meant a captured webhook payload + `x-trg-sig` header remained valid **forever**. In v2, `verifyWebhook()`:
1. Parses `x-trg-timestamp`, rejects missing/non-numeric timestamps, and rejects requests where `|nowSec - timestamp| > toleranceSec` (default **300 seconds**, configurable).
2. Splits `x-trg-sig` on whitespace (`"v2,0xabc... v2,0xdef..."`), allowing an operator rotating worker keys to dual-sign during a grace window.
3. Recovers signer via `viem.recoverMessageAddress` over `${event}.${ts}.${rawBody}` (supporting optional `acceptLegacyV1: true` flag for gradual migration) and compares against `trusted` worker addresses with `isAddressEqual`.

### 9.2 DNS-Rebinding-Safe SSRF Client (`src/delivery/http-client.ts`)

Fixing all 4 HTTP client gaps found in [src/actions/webhook.ts#L15-L93](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/actions/webhook.ts#L15-L93):

```ts
// Custom DNS-pinned undici.Agent: resolves once, rejects private/special CIDRs, binds socket to exact vetted IP
```

1. **Zero TOCTOU DNS Rebinding:** Uses a custom `undici.Agent` with a `connect.lookup` hook that resolves DNS **inside socket establishment**, validates **every** returned IPv4/IPv6 record before passing the exact pinned address to the TCP/TLS socket (SNI preserves original hostname for TLS cert validation).
2. **Complete IPv4 & IPv6 CIDR Blocklist (`!allowLocal`):**
   - **IPv4 Blocked:** `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT), `127.0.0.0/8`, `169.254.0.0/16` (cloud metadata `169.254.169.254`!), `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15` (benchmarking), `198.51.100.0/24`, `203.0.113.0/24`, `>= 224.0.0.0` (multicast/reserved).
   - **IPv6 Blocked:** `::/128`, `::1/128`, `::ffff:0:0/96` (both dotted AND normalized hex IPv4-mapped parsed cleanly via `bigint` 128-bit CIDR masking!), `64:ff9b::/96` & `64:ff9b:1::/48` (NAT64), `100::/64` (discard), `2001::/32` (Teredo), `2001:2::/48` (benchmark), `2001:db8::/32` (documentation), `2002::/16` (6to4), `fc00::/7` (ULA), `fe80::/10` (link-local), `ff00::/8` (multicast).
3. **Socket & Memory Protection:**
   - `redirect: "manual"` (never follow `301/302` to `http://169.254.169.254`).
   - Strictly caps response reads to **`RESPONSE_MAX_BYTES = 20_480`** (20 KB) for receipt diagnostics.
   - Guarantees `await res.body?.cancel()` inside `finally` on EVERY response (`2xx`, `4xx`, `5xx`), eliminating v1's undici socket pool exhaustion leak.

### 9.3 Two-Tier Delivery Retries, Circuit Breaker & DLQ Replay

- **Tier 1 (In-Run Fast Retries):** Immediate `1s` / `4s` jittered retries capped inside the workflow step budget (`20s`) so transient blips resolve synchronously before writing the receipt.
- **Tier 2 (Durable Async Delivery Queue & Long-Tail Retries):** For `webhook.http` and `notify.*` failures after Tier 1 (excluding non-retryable `400/401/403/404/410/422`):
  - Enqueues delivery in `StorageAdapter.deliveries` with Svix's schedule: `[5s, 60s, 300s, 1800s, 7200s, 21600s, 43200s]`.
  - Applies **±20% random jitter** (`JITTER_DELTA = 0.2`), enforces a **60s minimum overload penalty** on `429` or timeouts, and clamps honoring `Retry-After` headers strictly to `[baseDelay, baseDelay * 2]` (preventing a hostile receiver from returning `Retry-After: 99999999` to stall worker queues).
- **Per-Endpoint Circuit Breaker:** Tracks `firstFailureAt` and `consecutiveFailures` per `(destinationHash)` in storage. Any single `2xx` resets state to `CLOSED`. Continuous failure past `disableAfterHours` (default `72h` or `50` consecutive failures across >= `1h`) flips destination to `DISABLED`, stops hammering dead servers, and emits an operational `EndpointDisabled` alert to the operator channel.
- **DLQ & Bulk Point-in-Time Replay:** Failed deliveries enter `dlq_entries` with full headers/payload hash/last HTTP code/excerpt. Operators (via Studio UI, API, or `npx arkiv-triggers replay`) can replay `[since, until]` windows (max 14 days / 10,000 items), automatically excluding messages that already succeeded and tagging replays `triggerType: "manual"` so manual recovery never re-triggers automated exponential storms.

### 9.4 Decoupled High-Availability Telegram Architecture

In v1 ([src/actions/telegram.ts#L67-L96](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/actions/telegram.ts#L67-L96)), running `getUpdates` long-polling inside `startWorker` breaks with HTTP `409 Conflict` whenever 2+ HA replicas share `TG_TOKEN`. v2 separates linking from worker polling:
- **Cloud / HA Mode (`TELEGRAM_INGRESS=webhook`):** A dedicated stateless HTTP route (`POST /telegram/webhook`) verifies Telegram's `X-Telegram-Bot-Api-Secret-Token` header and answers `/start` directly, completely independent of how many execution workers run.
- **Self-Hosted Solo Mode (`TELEGRAM_INGRESS=polling`):** Preserves v1's zero-domain-needed `getUpdates` polling strictly when `workerCount === 1` and enabled explicitly.
- **Outbound Bot Rate Limiting:** Enforces Telegram's API caps via an internal token bucket (`<= 28 msgs/sec` global, `<= 1 msg/sec` per chat ID), respecting `parameters.retry_after` on `429`.

---

## 10. Security Architecture, Cryptography & Threat Model

### 10.1 Decoupled Key Management (`SignerProvider` & `SealKeyProvider`)

v1 derives the X25519 encryption key deterministically from the raw EVM private key ([src/seal.ts#L23-L26](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/seal.ts#L23-L26)). That design makes hardware/KMS signers (AWS KMS, GCP Cloud KMS, Turnkey, HashiCorp Vault) unusable because KMS APIs only sign digests — they never export raw secp256k1 private keys.

v2 splits signing and sealing into two independent abstractions:

1. **`SignerProvider` (`src/crypto/signer.ts`):**
   - Exposes `address`, `signTransaction(tx)`, `signMessage(msg)`, `signTypedData(...)`.
   - Implementations: `LocalEnvSigner` (OSS CLI / dev), `KmsSigner` (AWS/GCP KMS secp256k1), `VaultTransitSigner`, `TurnkeySigner`.
2. **`SealKeyProvider` (`src/crypto/seal.ts`):**
   - Uses an **independent 32-byte X25519 secret (`WORKER_SEAL_KEY`)** (plus optional `PREVIOUS_SEAL_KEYS` during rotation), or falls back cleanly to HKDF-derived key ONLY when running `LocalEnvSigner` with no explicit `WORKER_SEAL_KEY`.
   - Publishes `sealKey` and `sealKeyVer` inside `trg.worker` heartbeats so dashboards/SDKs automatically encrypt to the latest active sealing key while workers retain old private keys for decryption until existing rules expire.

### 10.2 Sealing v2 (`sealed:v2:`) with Context Binding (AAD)

v1 `sealed:v1:` encrypts secrets without Authenticated Associated Data (AAD), meaning an attacker could copy-paste a legitimate user's sealed Telegram ciphertext from Workflow A into Workflow B and trick a worker into sending alerts to that same sealed destination (ciphertext transplant attack).

**v2 Wire Format (`sealed:v2:<base64url>`):**
- **Key Agreement:** Ephemeral X25519 (`ephPriv`, `ephPub`) + Worker X25519 (`recipPub`).
- **KDF:** `HKDF-SHA256(sharedSecret, salt = ephPub || recipPub, info = "opentrigger/seal/v2")`.
- **AEAD Cipher:** `XChaCha20-Poly1305` with **24-byte random nonce** and **AAD**:
  `aad = utf8(JSON.stringify({ app, creator: creator.toLowerCase(), worker: worker.toLowerCase(), field }))`
- **Verification:** `openSealedV2()` binds opening strictly to the rule's authentic `creator` (`e.creator`, enforced by Arkiv!), target `worker`, and `field` (`"chat"`, `"url"`, `"headers.authorization"`). Even if an attacker copies `sealed:v2:...` verbatim into their own workflow, Poly1305 tag verification **fails deterministically**.
- *Note:* `openSealedV1()` remains supported in read-only backwards-compatibility mode for `v=1` entities.

### 10.3 Two-Wallet Isolation & Blast-Radius Guardrails

- **Operator Cold Wallet vs Worker Hot Wallet:** The operator signs one off-chain EIP-191 proof (`operatorMessage(workerAddress)`) linking identity in `trg.worker`. The hot worker holds only minimal operational `$GLM` (`~2-10 GLM`), preventing catastrophic key-compromise loss.
- **Per-Workflow & Global Blast-Radius Controls:**
  - `guardrails.maxRuns`: Halts workflow automatically after N executions.
  - `guardrails.maxSpendGlm`: Hard cumulative gas cap per workflow/monitor.
  - `guardrails.maxExtendDays`: Prevents `extendDays = 999999` attacks on shared workers.
  - Global Worker Circuit Breaker: Pauses `WORKER_MODE=any` intake if worker spend rate exceeds `MAX_GLM_PER_HOUR`.

### 10.4 STRIDE Threat Model Matrix

| Threat Category | Concrete Attack Vector | Blast Radius | v2 Control & Verification |
|---|---|---|---|
| **Spoofing** | Attacker replays old `x-trg-sig` payload or spoofs Telegram `/start` link | Fake business actions on user server | `x-trg-timestamp` ±300s canonical signature; `X-Telegram-Bot-Api-Secret-Token` on webhook ingress |
| **Tampering** | Copying user's `sealed:v1` secret into attacker's rule; modifying `opentrigger.json` expressions | Secret destination hijack; unintended workflow triggers | `sealed:v2` AAD bound to Arkiv-verified `e.creator`; non-Turing-complete AST evaluator (no `eval`) |
| **Repudiation** | Disputing whether a trigger fired on time or why an action skipped/failed | Loss of audit trust | Immutable `trg.receipt` (`onchain` or EIP-191 `signed` + hourly Merkle root) with block, `txHash`, HTTP code, latency |
| **Info Disclosure** | Accidentally committing Discord/Slack webhook URLs or Bearer headers into public Arkiv JSON | Secret URL leakage to public chain watchers | Static secret detector (`ruleWarnings` + `validate` error), `SecretRef` `env`/`vault` enforcement, `sealed:v2` URL & header encryption |
| **Denial of Service** | DNS rebinding to `169.254.169.254`, infinite HTTP redirect/body flood, 1,000 spam rules starving shared batch, 429 RPC storm | Cloud metadata SSRF, worker OOM, total queue starvation | DNS-pinned `undici.Agent` + full IPv6/IPv4 CIDR blocks, 20KB read limit + `body.cancel()`, WFQ per-creator fairness, shared `BlockClock` + weighted RPC failover |
| **Elevation / Drain** | Stranger creates `worker: "any"` `arkiv.extend` rule draining public worker `$GLM` | Total wallet drain | `PolicyEngine.canExecute()` rejects free public `extend`; Cloud requires **Prepaid Gas Tank** reservation before execution |

---

## 11. Economics, Policy Hooks & OpenTrigger Cloud Business Model

### 11.1 The OSS ↔ Cloud Architectural Seam (`PolicyEngine`)

To keep `arkiv-triggers` 100% open-source (MIT) with **zero proprietary SaaS lock-in**, while enabling OpenTrigger Cloud to operate safely as a profitable multi-tenant business, all execution permission and gas accounting pass through one narrow interface (`src/policy/interface.ts`):

```ts
export type PolicyDecision =
  | { allowed: true; reservationId?: string; maxGasWei?: bigint; receiptMode: "onchain" | "signed" }
  | { allowed: false; code: "QUOTA_EXCEEDED" | "INSUFFICIENT_GAS_TANK" | "ACTION_NOT_PERMITTED" | "RATE_LIMITED"; reason: string }

export interface PolicyEngine {
  canExecute(ctx: {
    workflow: WorkflowDefinitionV2 | Rule
    creator: Hex
    step: WorkflowStep
    estimatedGasWei: bigint
  }): Promise<PolicyDecision>

  onExecuted(ctx: {
    decision: Extract<PolicyDecision, { allowed: true }>
    workflowKey: Hex
    runId: string
    creator: Hex
    actualGasWei: bigint
    receiptSig?: Hex
    outcome: ActionOutcome
  }): Promise<void>
}
```

- **OSS Default (`LocalPolicyEngine`):** Free, unlimited on `WORKER_MODE=own`; when `mode="any"`, enforces operator-configured `allowActions` (e.g., disables public `extend` unless creator is in `allowedCreators`), `maxExtendDays`, and `maxRunsPerCreatorPerHour`.
- **OpenTrigger Cloud (`CloudBillingPolicyEngine`):** Queries tenant subscription tier, verifies rate limits, atomically reserves estimated `$GLM` from the tenant's **Prepaid Gas Tank** prior to submission, and settles exact gas cost (+ margin) on completion.

### 11.2 Hybrid SaaS + Prepaid Gas Tank Business Model

| Tier | Target Customer | Monthly Fee | Included Execution Quota | Arkiv Keep-Alives (`arkiv.extend`) & EVM | Receipt Mode |
|---|---|---|---|---|---|
| **Self-Hosted (MIT)** | Protocol teams with DevOps | **\$0 (OSS)** | Unlimited (own RPC/Arkiv key) | Unlimited (own `$GLM` wallet) | `onchain` |
| **Cloud Free / Hobby** | Hackathon builders, testing | **\$0/mo** | 2 active workflows, 500 alerts/mo | **Disabled** (prevents free wallet drain!) | `signed` |
| **Cloud Pro** | Startups, AI agents, DAOs | **\$29-49/mo** | 25 workflows/monitors, 25k runs/mo, DLQ 14d, Telegram/Slack/Discord | **Enabled via Prepaid Gas Tank** | `signed` or `onchain` |
| **Cloud Team / Scale** | Production DeFi / DePIN on Arkiv | **\$199/mo** | Unlimited workflows, 250k runs/mo, 99.9% SLA, team RBAC, GitOps CI token | **Prepaid Gas Tank** (`$GLM` + 15% margin) + EVM L2 relayer | `onchain` + Merkle |
| **Enterprise Dedicated** | Institutional protocols | **Custom (\$750+/mo)** | Isolated dedicated worker pods, KMS/Vault keys, PagerDuty, custom SLAs | Direct protocol wallet or Managed Gas Tank | `onchain` |

#### Gelato-Style Prepaid Gas Tank Double-Entry Ledger (Cloud Postgres)
Web2 backends and autonomous AI agents often want to automate Arkiv **without managing hot `$GLM` private keys everywhere**. Teams fund their OpenTrigger Gas Tank via **Stripe (USD card)**, **USDC**, or **`$GLM` transfer**:

```sql
CREATE TABLE gas_tank_accounts (
  tenant_id       TEXT PRIMARY KEY,
  balance_wei     NUMERIC(78, 0) NOT NULL DEFAULT 0 CHECK (balance_wei >= 0),
  reserved_wei    NUMERIC(78, 0) NOT NULL DEFAULT 0 CHECK (reserved_wei >= 0),
  low_watermark   NUMERIC(78, 0) NOT NULL DEFAULT 0,
  auto_topup_cfg  JSONB,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE gas_tank_ledger (
  entry_id        UUID PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES gas_tank_accounts(tenant_id),
  kind            TEXT NOT NULL CHECK (kind IN ('deposit', 'reserve', 'settle', 'release', 'refund')),
  amount_wei      NUMERIC(78, 0) NOT NULL, -- positive credit or negative debit
  base_gas_wei    NUMERIC(78, 0),          -- raw chain tx gas paid by OpenTrigger worker
  margin_bps      INTEGER,                 -- e.g. 1800 = 18% fee covering infra & GLM price risk
  run_id          TEXT,
  tx_hash         TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

1. **Before Action (`reserve`):** `available = balance_wei - reserved_wei`. Atomic SQL `UPDATE` reserves `estimatedGasWei * (1 + marginBps/10000)`. If insufficient, `canExecute` returns `INSUFFICIENT_GAS_TANK` cleanly and triggers a low-balance notification to the tenant.
2. **After Tx Confirmation (`settle` + `release`):** Credits unused reserve difference immediately so tenants pay ONLY `(actualGasUsed * effectiveGasPrice) * (1 + margin)` (typically 15-25%).

### 11.3 Configurable `receiptMode` & Unit Economics

Not every high-frequency monitor needs a separate on-chain transaction for every single alert:
- **`receiptMode: "onchain"`:** Writes every `trg.receipt` directly to Arkiv (default for `arkiv.extend`, governance/financial flows, and OSS workers).
- **`receiptMode: "signed"`:** The worker signs the exact same canonical `trg.receipt` payload using EIP-191, stores it immediately in OpenTrigger Cloud / SQLite (available via SDK & REST in < 20ms), and anchors **hourly Merkle roots** of all signed receipts onto Arkiv. Cuts high-volume alerting gas costs by **> 85%** while preserving cryptographic non-repudiation!

| Cost Component (per 1,000 Triggers Fired) | v1 (`0.1.2`) | v2 OSS (`OnChainCoordinator` + Batch) | v2 Cloud (`CloudCoordinator` + `signed` Receipt) |
|---|---|---|---|
| **Coordination Claim Transactions** | 1,000 writes (batched up to 60) | ~150 writes (HRW skips redundant/contested claims; 0 in `own` mode) | **0 on-chain claim writes** (Redis/Postgres lock) |
| **Confirmation Deletion Scans** | Up to 130,000 `eth_getLogs` calls | **0 RPC calls** (local SQLite index) | **0 RPC calls** (shared Postgres index) |
| **Proof / Receipt Transactions** | 1,000 `trg.receipt` writes | ~20 batched tx (`P0` group commit) | **1 hourly Merkle anchor tx** (all receipts EIP-191 signed) |
| **Total On-Chain Writes per 1k Fires** | ~2,000 entity writes | **~1,000 - 1,150** (tightly batched) | **~1 - 20** (only state-changing `arkiv.*` actions + anchor) |

---

## 12. Ecosystem Integrations (AI Agents, n8n, Cross-Chain EVM)

### 12.1 `arkiv-triggers-mcp` — Native MCP Server for Autonomous AI Agents

With Arkiv's strategic focus on **AI Agent Memory + Arkiv MCP**, autonomous agents store conversation logs, RAG embeddings, checkpoints, and leases on Arkiv — and risk silently losing them to TTL expiry unless monitored. Shipping a companion Model Context Protocol (MCP) server (`npx arkiv-triggers-mcp`) turns OpenTrigger into the **automated nervous system for Arkiv AI agents**:

| MCP Tool / Resource | Purpose | Safety Guardrail |
|---|---|---|
| `create_keepalive_workflow` | Registers a `collection.expiring` + `arkiv.extend` (+ optional `archive.cold`) monitor over an agent's memory entities | Validates `maxExtendDays` & Prepaid Gas Tank balance |
| `create_waitpoint_rule` | Creates a `wait.entity` / `entity.expiring` callback that wakes the agent via `webhook.http` or MCP notification | Never puts agent API keys or plaintext secrets on Arkiv |
| `create_anomaly_monitor` | Sets up a `monitor.anomaly` or `monitor.heartbeat` dead-man's switch for an autonomous loop | Enforces cooldown & digest defaults to avoid alert floods |
| `inspect_run_timeline` | Reads `trg.run`, `trg.waitpoint`, and `trg.receipt` audit trail | Read-only scoped query |
| `estimate_workflow_gas` | Calculates exact `$GLM` cost per firing + recommended Prepaid Gas Tank reserve | Offline/read-only estimate |
| `opentrigger://schemas/v2` | MCP Resource exposing `opentrigger.json` schema & safe AST operators | Eliminates LLM hallucinated rule syntax |

### 12.2 `n8n-nodes-arkiv-triggers` — Clean Leverage of 400+ Web2 Apps

Rather than cloning n8n inside OpenTrigger, a lightweight separate npm package (`n8n-nodes-arkiv-triggers`) bridges both ecosystems cleanly:
- **OpenTrigger Trigger Node:** Exposes an n8n webhook URL, automatically runs `verifyWebhook()` (checking `x-trg-timestamp` within ±300s and EIP-191 signature over `${eventId}.${timestamp}.${body}`), deduplicates retries by `x-trg-event`, and outputs normalized typed JSON directly into Slack, Notion, Linear, HubSpot, Airtable, or PostgreSQL n8n nodes.
- **OpenTrigger Action Node:** Wraps `createWorkflow`, `pauseWorkflow`, `sealForWorker`, and `extendEntity` using n8n credentials (operator key or OpenTrigger Cloud API key).

### 12.3 Cross-Chain Arkiv <-> EVM L2 Architecture (EEZ Ready)

As Arkiv integrates into the **Ethereum Economic Zone (EEZ)** alongside Base, Arbitrum, and Optimism:
1. **EVM L2 -> Arkiv (`evm.event` trigger):** Worker maintains a lightweight `viem` log poller per configured EVM RPC (reusing OZ Monitor's `confirmationBlocks` + bounded recovery model). An L2 event (e.g., `SubscriptionPurchased(user, tier)` or `ProposalCreated(id)`) triggers `arkiv.create` / `arkiv.extend` on Arkiv automatically.
2. **Arkiv -> EVM L2 (`evm.call` action):** When an Arkiv entity expires without renewal, reaches quorum (`wait.quorum`), or crosses a monitor anomaly threshold, the workflow submits a pre-encoded allowlisted contract call (e.g., `pauseProtocol()`, `settleEpoch()`, or Safe Transaction Guard execution) via dedicated EVM relayer wallet / Gelato Relay, logging the resulting EVM `txHash` inside `trg.receipt`.

---

## 13. Studio UI / Workflow Canvas Architecture (Repo 2 Interface)

Although the UI lives in the sibling repository ([arkiv-triggers-dashboard](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers-dashboard)), **Repo 1 (`arkiv-triggers`) owns the canonical workflow AST, validator, simulator, and design contract** that drives the Studio Canvas.

### 13.1 Visual Design Language & Design Tokens

Reviewed and verified against the Studio Canvas v3 mockup ([stitch-canvas-v3.png](file:///C:/Users/soumy/.gemini/antigravity/brain/507c879c-4ea6-4c1e-9d1f-b8f2adb0bbb7/stitch-canvas-v3.png), Stitch Screen `projects/7071995256057679168/screens/e8b0a1615c2b4695860f20cad1082885`), the Studio explicitly rejects cluttered "hackathon sticker UI" (no sirens, no lock emojis inside pills, no floating `SELECTED` stickers, no clipped cards):

- **Typography:** `Geist` (UI headings/body) + `Geist Mono` (entity keys `0x...`, block heights, `$GLM` amounts, timestamps).
- **Light Mode Surface Tokens:** Warm Alabaster Canvas `#fbfaf8`, Navigation Rail `#f4f3f0`, Card Surface `#ffffff`, Sunken Well `#f7f6f3`, Hairline Borders `#e9e7e2`, Primary Ink `#1d1c1a`, Secondary Ink `#64615a`, Indigo Brand Accent `#4b5bd6`.
- **Dark Mode Surface Tokens:** Canvas `#1a1a19`, Rail `#151514`, Surface `#1d1d1c`, Indigo Accent `#8e9af3`.
- **Semantic Category Accents (Left Accent Stripe / Crisp Pill Text Only):**
  - Success / Live (`#25754b`), Arkiv Chain Trigger (`#3570c4`), Flow Logic (`#7652c2`), Waitpoint / Timer (`#1e8580`), Warning / Anomaly (`#8f5e0e`), Extend / Ops (`#c0612b`), Failure / Error (`#b23c30`).

### 13.2 Information Architecture, 6-Item Navigation & Connections Model

OpenTrigger v2 eliminates the split between "Rules" and "Workflows" by consolidating the dashboard shell ([Shell.jsx](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers-dashboard/src/shell/Shell.jsx), [App.jsx](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers-dashboard/src/App.jsx)) into **6 clean top-level sidebar items**. **Studio Canvas is not a separate 7th tab** — every workflow opens directly into its Canvas, exactly how Zapier, Make, and n8n work:

```text
Sidebar (6 items)
├── 1. Overview        /                    Health summary, next deadlines, Gas Tank balance, recent failures
├── 2. Workflows       /workflows           Unified table of Workflows, Monitors & legacy v1 Rules (filter pills)
│     ├── + New button /workflows/new       Studio Canvas (blank or starter template: Trigger -> Action)
│     └── Click a row  /workflows/:key      Studio Canvas [Canvas | Runs | Code]
├── 3. Runs & DLQ      /runs                Global execution feed, verifiable receipts, 1-click DLQ replay
├── 4. Workers         /workers             Online workers, $GLM balance, heartbeats, coord mode, seal keys
├── 5. Connections     /connections         Telegram, Slack, Discord, PagerDuty, HTTPS Webhooks, S3/IPFS, EVM RPCs
└── 6. Settings        /settings            Account, Prepaid Gas Tank billing, API & GitOps CLI tokens, theme
```

#### v1 -> v2 Page Consolidation

| v1 Dashboard Page | v2 Destination | Engineering Rationale |
|---|---|---|
| `Rules.jsx` (`/rules`) | **Renamed -> `Workflows` (`/workflows`)** | Single list/table with filter pills (`All · Monitors · Keep-Alives · Scheduled · Shadow`); legacy `v=1` `trg.rule` entities appear seamlessly alongside `v=2` workflows and monitors. |
| `RuleEditor.jsx` (`/rules/new`) | **Retired (Removed)** | Replaced completely by Studio Canvas (`/workflows/new`). Simple 2-node rules (`Trigger -> Action`) are still 15-second flows via starter templates, avoiding dual editor maintenance. |
| `RuleDetail.jsx` (`/rules/:key`) | **Merged into `/workflows/:key`** | Unified view with a top `[Canvas | Runs | Code]` switcher — inspect the DAG, inspect run timelines/receipts, or edit `opentrigger.json` in one place. |
| `Activity.jsx` | **Upgraded -> `Runs & DLQ` (`/runs`)** | Adds step-level timelines, `signed` vs `onchain` receipt filtering, and `[since, until]` DLQ bulk replay. |

#### Adaptive Sidebar Behavior
- **List Pages** (`Overview`, `Workflows` list, `Runs & DLQ`, `Workers`, `Connections`, `Settings`): Render the **expanded sidebar with text labels** so fleet navigation is unmistakable.
- **Canvas Routes** (`/workflows/new`, `/workflows/:key`): **Auto-collapse into the `52px` icon rail** (preserving the 6 icons + connected wallet `0x` pill with hover tooltips, matching [stitch-canvas-v3.png](file:///C:/Users/soumy/.gemini/antigravity/brain/507c879c-4ea6-4c1e-9d1f-b8f2adb0bbb7/stitch-canvas-v3.png)), freeing horizontal space for the DAG workspace and `320px` Right Inspector. Clicking **`Workflows`** in the top-left breadcrumb (`Workflows / Escrow Settlement Saga`) returns to `/workflows`.

#### Two-Place `Connections` Model (Secrets Once, Reused Everywhere)
1. **Configure & Seal Once (`/connections` <-> `destinations` in `opentrigger.json`):** Users add Telegram chats (`/start` linking flow), Slack/Discord webhook URLs, PagerDuty routing keys, custom HTTPS webhooks (with optional `Authorization` headers), S3/R2/IPFS archival credentials, and EVM RPC endpoints once in **Connections**. Credentials are sealed (`sealed:v2:`) or stored off-chain via `SecretRef`, display *"Used by N workflows"* + circuit-breaker health, and can be rotated in one place.
2. **Select on Any Action Node (Canvas Inspector):** Inside an Action node's `320px` Right Inspector, the user chooses an existing connection from a clean dropdown (with an inline **`+ Add new`** shortcut so first-time users never lose canvas context) and configures only step-specific templates/retry behavior.

### 13.3 Hybrid Vertical Auto-Layout Canvas (`@xyflow/react` + `@dagrejs/dagre`)

```text
+----+------------------------------------------------------------------+------------------+
| 52 | Top Bar (48px): Breadcrumb / Workflow Title + Mode [Canvas | Code] |  [Test] [Deploy] |
| px +------------------------------------------------------------------+------------------+
|    |                                                                  |                  |
| R  |                 [ Trigger Node (248px compact card) ]            |  Right Inspector |
| a  |                                  |                               |  (320px drawer,  |
| i  |                    [ Condition / Switch Node ]                   |   opens on node  |
| l  |                       /                    \                     |   click only)    |
|    |           (then)     /                      \    (else)          |                  |
|    |     [ Action Node ]                  [ Waitpoint / Alert ]       |  - Step Form     |
|    |                                                                  |  - Secret Seal   |
|    |                 (dot-grid #fbfaf8 workspace)                     |  - Dry-Run Test  |
+----+------------------------------------------------------------------+------------------+
```

- **Deterministic Vertical DAG Layout:** `@dagrejs/dagre` computes non-overlapping `(x, y)` coordinates automatically (`rankdir: "TB"`, `nodesep: 48`, `ranksep: 64`) on `248px`-wide cards with orthogonal `smoothstep` edge routing and `+` branch insertion handles — **making overlapping or clipped branch cards mathematically impossible**.
- **Full-Height `52px` Icon Rail:** Hosts the collapsed 6-item primary navigation (`Overview`, `Workflows`, `Runs & DLQ`, `Workers`, `Connections`, `Settings`) + `0x` wallet badge with zero horizontal double-headers.

### 13.4 Progressive Disclosure Interaction Specification

| Interaction State | Visible UI Chrome | Hidden Until Triggered |
|---|---|---|
| **Rest** | Crisp `248px` card with 3px category icon badge, 1-line title, 1-line summary (`1,800 blocks early · app=oracle`), and subtle status dot | Block countdowns, latency numbers, gas stats, action buttons, JSON forms |
| **Hover** | Reveals floating dark/light precision tooltip (`Next check in ~4m 12s · Block #891,420`) + subtle top-right quick triggers (`Run test`, `More`) | Full configuration fields |
| **Click (Selected)** | `1.5px` `#4b5bd6` crisp focus ring on card + opens contextual **`320px` Right Inspector Drawer** | Competing drawers or multi-panel clutter |

### 13.5 Bidirectional `Canvas | Code` Sync

Both the visual DAG canvas and the **`Code` (`opentrigger.json`) tab** read and mutate the **exact same canonical AST** exported by `src/schema/opentrigger-config.ts`:
- Editing a node in the Inspector updates `opentrigger.json` deterministically in memory.
- Pasting or editing JSON in `Code` view re-runs `@dagrejs/dagre` layout in < 5ms and highlights schema validation errors inline on the corresponding node.
- **No Lock-In Export:** Teams can prototype visually in Studio Canvas, click **Export `opentrigger.json`**, commit it to GitHub, and deploy via CI (`npx arkiv-triggers deploy`).

---

## 14. Observability, Testing, Chaos Engineering & Operations

### 14.1 Structured Logging & Prometheus `/metrics`

Plain `console.log` ([src/worker.ts#L171](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts#L171)) is replaced with structured JSON logs (`traceId`, `runId`, `workflowKey`, `block`, `worker`, `latencyMs`) with strict automatic secret redaction (`TG_TOKEN`, `ARKIV_ACCESS_KEY`, `WORKER_KEY`, `WORKER_SEAL_KEY`, `Authorization` headers).

The worker exposes `GET /metrics` (Prometheus text format) alongside `/healthz` and `/readyz`:

| Metric Name | Type | Labels | Alert Threshold (Recommended) |
|---|---|---|---|
| `opentrigger_head_block` | Gauge | `network` | Static for > `45s` -> Critical Pager |
| `opentrigger_blocks_behind` | Gauge | `network` | `> 25` blocks for `2m` -> Warning; `> 100` -> Critical |
| `opentrigger_trigger_latency_blocks` | Histogram | `network`, `trigkind` | P99 `> 4` blocks -> Warning |
| `opentrigger_rpc_requests_total` | Counter | `network`, `endpoint`, `method`, `status` | Error rate `> 5%` or `429` spike -> Warning |
| `opentrigger_arkiv_quota_remaining` | Gauge | `network`, `endpoint` | `< 15%` remaining -> Warning; `< 5%` -> Critical |
| `opentrigger_wallet_balance_glm` | Gauge | `network`, `worker` | `< 1.0 GLM` -> Warning; `< 0.25 GLM` -> Critical |
| `opentrigger_writer_batch_size` | Histogram | `lane` | Monitors batch packing efficiency |
| `opentrigger_writer_pending_queue` | Gauge | `lane` | `> 200` -> Backpressure Warning |
| `opentrigger_runs_total` | Counter | `status`, `source`, `action` | `status="failed"` spike -> Alert |
| `opentrigger_webhook_delivery_duration_seconds` | Histogram | `status_class` | P95 `> 5s` -> Warning |
| `opentrigger_dlq_depth` | Gauge | `tenant` | Increasing monotonically -> Alert |
| `opentrigger_circuit_breaker_open` | Gauge | `destination_hash` | Any `1` -> Operational Warning |

- **`GET /healthz` (Liveness):** Returns `200` while block progress watchdog is advancing; returns `503` (and triggers clean exit so orchestrator restarts) if stalled `>= 120s`.
- **`GET /readyz` (Readiness):** Returns `200` only after initial rule/monitor load + SQLite/Postgres migration + minimum `$GLM` balance check complete.

### 14.2 Testing & Chaos Engineering Verification Pyramid

| Layer | Runner & Scope | Key Scenarios Tested |
|---|---|---|
| **1. Fast Unit Tests** | Vitest (`< 5s`, no network) | Schema v1/v2 roundtrips; lowercase/u64/128B guards; safe Expression AST + prototype-pollution rejection + ReDoS cap; **Svix SSRF IPv4/IPv6 CIDR suite (NAT64/6to4/Teredo/IPv4-mapped/rebinding)**; `verifyWebhook` v2 replay window + key rotation; `sealed:v2` AAD mismatch rejection; Rendezvous HRW determinism. |
| **2. Fault-Injection & Chaos Harness** | Mock Arkiv RPC + `undici` MockAgent (`< 30s`) | **(a) Post-inclusion RPC timeout in `Writer`:** prove receipt check prevents double-write; **(b) Arkiv `429 Retry-After: 3217`:** verify immediate failover to secondary RPC without hanging; **(c) WS drop mid-burst:** verify `BlockClock` fallback + gap queued to `Recovery`; **(d) Two-worker race:** verify primary claims at `T-8`, backup stays silent unless primary fails; **(e) `SIGTERM` mid-recovery:** verify chunk returns to `Pending`, never `Failed`. |
| **3. Live Rabdi Integration & Soak** | Real `@arkiv-network/sdk@1.0.1` against Rabdi (`7794095`) | Full DAG (`expire -> archive.cold -> extend additive -> wait.entity -> webhook`); `opentrigger.json` `dry-run` + `deploy`; 100 concurrent workflows load test checking `0` duplicate fires and `< 2` blocks median latency; 24-hour continuous RSS memory flatness check. |

### 14.3 CI/CD & Two-Region High-Availability Deployment

- **GitHub Actions CI (`.github/workflows/ci.yml`):** Runs on every PR: `tsc --noEmit`, ESLint, unit tests, fault-injection chaos suite, `npm pack --dry-run` tarball cleanliness audit, and `opentrigger validate`. On release tags: builds multi-arch (`linux/amd64`, `linux/arm64`) non-root Docker images pushed to GHCR with SLSA provenance + SBOM.
- **Cloud Production HA Topology (2 Regions):** Active-active workers across e.g. `us-east` (Primary) and `eu-central` (Secondary) sharing Regional Read Replicas + Primary Postgres `CloudCoordinator` + Redis lease cluster + KMS signers + stateless Telegram Webhook endpoint behind Cloudflare/Fly Anycast.

---

## 15. Phased Migration & Release Roadmap

Every phase preserves backwards compatibility for `v=1` entities on-chain while systematically eliminating v1's technical debt.

### Phase 0: Repository Hygiene & Rabdi / SDK 1.0.1 Baseline
- **Scope:** Reconcile `main` branch divergence (`ahead 3, behind 4`), remove stray untracked root screenshots (`aadhaar-test-card.png`, `railway-cleanup.jpg`, `vercel-relay-live.jpg`), upgrade `@arkiv-network/sdk` from `0.8.1` -> `1.0.1`, remove all `.atBlock(head)` calls from [src/query.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/query.ts) & [src/worker.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts), and replace hardcoded `tiramisu` / `BLOCK_SECONDS = 2` with `NetworkConfig` defaulting to Rabdi (`7794095`).
- **Done When:** `npm run build`, `npm run typecheck`, unit tests, and basic SDK live smoke tests pass cleanly against Arkiv Rabdi.

### Wave 1 (`v0.2`): Non-Breakable Core & Security Hardening
- **Files:** `src/network/*`, `src/storage/sqlite.ts`, `src/ingester/*`, `src/writer/writer.ts`, `src/crypto/*`, `src/delivery/*`, `src/policy/*`, `src/obs/*`.
- **Deliverables:** Shared `BlockClock`, O(1) indexed `wasDeleted()`, bounded Missed-Block Recovery, bounded LRU caches, receipt-verified nonce-safe `Writer` v2, Svix-grade `verifyWebhook` v2 (`x-trg-timestamp` + multi-key), DNS-pinned `undici.Agent` SSRF client + `body.cancel()`, decoupled `WORKER_SEAL_KEY` + `sealed:v2` AAD, `LocalPolicyEngine` preventing free public `arkiv.extend`, additive `arkiv.extend`, Prometheus `/metrics`, GitHub Actions CI.
- **Done When:** All Chaos/Fault-Injection tests (RPC timeout after inclusion, 429 storm, DNS rebinding test, two-worker race) pass 100%, and 24-hour Rabdi soak shows flat RSS memory.

### Wave 2 (`v0.3`): Monitoring Engine, GitOps & Rich Workflow Primitives
- **Files:** `src/schema/v2.ts`, `src/schema/opentrigger-config.ts`, `src/engine/*`, `src/coord/onchain-hrw.ts`, `src/cli.ts`.
- **Deliverables:** `trg.workflow`, `trg.monitor`, `trg.run`, `trg.waitpoint`; full Trigger/Flow/Action catalog (`collection.expiring`, `monitor.anomaly`, `monitor.heartbeat`, `monitor.wallet`, `switch`, `wait.entity` TTL waitpoints, `wait.quorum`, `wait.approval`, `parallel`, `batch.map`, `digest`, `cooldown`, `try/compensate`, `archive.cold` IPFS/S3); `opentrigger.json` + CLI `validate`/`dry-run`/`diff`/`deploy`/`shadow`; Rendezvous Hashing `OnChainCoordinator`; Weighted Fair Queuing.
- **Done When:** End-to-end Rabdi test executes a chained workflow (`collection.expiring -> archive.cold -> extend additive -> wait.entity -> signed webhook`), and `dry-run` replays historical Rabdi blocks accurately.

### Wave 3 (`v0.4`): OpenTrigger Cloud, Gas Tank & Ecosystem
- **Files:** `src/coord/cloud.ts`, `src/policy/gas-tank.ts`, `src/delivery/dlq.ts`, stateless Telegram webhook ingress, companion packages (`arkiv-triggers-mcp`, `n8n-nodes-arkiv-triggers`), and Repo 2 (`arkiv-triggers-dashboard` Studio Canvas v3 integration).
- **Deliverables:** `CloudCoordinator` (Postgres/Redis), Prepaid Gas Tank double-entry ledger, `receiptMode: "signed"` + hourly Merkle anchors, per-endpoint circuit breakers + DLQ + bulk `[since, until]` replay, stateless Telegram ingress, MCP server, official n8n node, and v3 DAG Canvas + bidirectional `opentrigger.json` sync.
- **Done When:** Multi-replica Cloud cluster runs HA failover cleanly with zero `409 Conflict` Telegram errors, zero duplicate triggers, and Verified Gas Tank reserve/settle accuracy within 1 wei.

### Wave 4 (`v1.0`): Arkiv Mainnet Launch & Production Hardening
- **Deliverables:** Independent security audit of sealing (`sealed:v2`), SSRF HTTP client, and KMS/HSM `SignerProvider` integrations (AWS KMS, GCP KMS, Turnkey); Arkiv Mainnet `NetworkConfig` preset; Cross-chain Base/Arbitrum EVM L2 triggers & Safe relayer; 2-region HA SLA deployment.
- **Done When:** Zero High/Critical security findings, Mainnet readiness checklist signed off, and `1.0.0` published cleanly to npm and GHCR.
