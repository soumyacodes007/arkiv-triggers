# OpenTrigger (`arkiv-triggers`) v1.0 Mainnet Readiness & Security Checklist

Every critical production invariant maps directly to its implementation and automated verification.

## 1. Key Management & Cryptography
| Invariant | Implementation | Verification |
|---|---|---|
| Remote KMS/HSM signers never expose raw secp256k1 private keys | [src/crypto/kms.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/crypto/kms.ts), [src/crypto/signer.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/crypto/signer.ts) | `test/kms-signer.test.ts` |
| ASN.1 DER parsing rejects malformed/truncated/negative scalars | [src/crypto/kms.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/crypto/kms.ts) (`parseDerSignature`) | `test/kms-signer.test.ts` |
| EIP-2 low-S canonicalization & recovery address verification | [src/crypto/kms.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/crypto/kms.ts) (`normalizeLowS`, `recoverSecp256k1Signature`) | `test/kms-signer.test.ts` |
| KMS worker startup fails closed if `sealKeyProvider` is omitted | [src/worker.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts) | `test/worker-v2-runtime.test.ts` |
| `sealed:v2:` XChaCha20-Poly1305 binds AAD (`creator`, `worker`, `field`, `app`) | [src/seal.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/seal.ts) | `test/security.test.ts` |

## 2. Network, SSRF & Webhook Security
| Invariant | Implementation | Verification |
|---|---|---|
| DNS-pinned HTTP client blocks IPv4/IPv6 private, link-local, NAT64, 6to4, Teredo, metadata CIDRs | [src/delivery/http-client.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/delivery/http-client.ts) | `test/security.test.ts` |
| Svix v2 webhook signatures (`${eventId}.${ts}.${body}`, ±300s replay window, key rotation) | [src/webhook.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/webhook.ts) | `test/security.test.ts` |
| Constant-time Telegram webhook secret validation (`timingSafeEqual`) | [src/delivery/telegram-webhook.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/delivery/telegram-webhook.ts) | `test/cloud-wave3.test.ts` |
| Zero arbitrary code execution in workflow expressions (safe AST + ReDoS guard) | [src/engine/expr.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/engine/expr.ts) | `test/workflow-engine.test.ts` |

## 3. Reliability, Coordination & Economics
| Invariant | Implementation | Verification |
|---|---|---|
| Single shared `BlockClock`, weighted RPC failover, fast `429` switching | [src/network/clock.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/network/clock.ts), [src/network/transport.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/network/transport.ts) | `test/chaos.test.ts` |
| Receipt-verified, nonce-tracked P0/P1/P2 `GroupCommitWriter` | [src/writer/writer.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/writer/writer.ts) | `test/chaos.test.ts` |
| Zero duplicate fires under 2 competing `CloudCoordinator` replicas (1,000 triggers) | [src/coord/cloud.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/coord/cloud.ts) | `npm run soak` |
| Double-entry Prepaid Gas Tank exact 1-wei conservation | [src/policy/gas-tank.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/policy/gas-tank.ts) | `test/cloud-wave3.test.ts`, `npm run soak` |
| `receiptMode: "signed"` + hourly Merkle root anchoring | [src/receipts/signed.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/receipts/signed.ts), [src/worker.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/worker.ts) | `test/worker-v2-runtime.test.ts` |
| Bounded LRU/TTL caches prevent unbounded RSS growth | [src/storage/lru.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/storage/lru.ts) | `npm run soak` |
| Free public `arkiv.extend` blocked by `LocalPolicyEngine` / free tier | [src/policy/local.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/policy/local.ts), [src/policy/gas-tank.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/policy/gas-tank.ts) | `test/security.test.ts`, `test/cloud-wave3.test.ts` |

## 4. Cross-Chain EVM L2 Safety
| Invariant | Implementation | Verification |
|---|---|---|
| Confirmation lag, chunked `getLogs`, `txHash:logIndex` dedupe, checkpointing | [src/crosschain/evm-listener.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/crosschain/evm-listener.ts) | `test/crosschain-wave4.test.ts` |
| Strict `(chainId, contract, 4-byte selector)` allowlist + value/gas caps + simulate-first | [src/crosschain/evm-relayer.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/crosschain/evm-relayer.ts) | `test/crosschain-wave4.test.ts` |
| Direct & Safe multisig proposal relay + shadow `dryRun` mode | [src/crosschain/evm-relayer.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/crosschain/evm-relayer.ts) | `test/crosschain-wave4.test.ts` |

## 5. Runtime Operations & Packaging
| Check | Location |
|---|---|
| Non-root multi-stage Node 22 Alpine container with `/healthz` `HEALTHCHECK` | [Dockerfile](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/Dockerfile), [.dockerignore](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/.dockerignore) |
| 2-replica Cloud HA staging topology (Postgres + Redis + webhook Telegram ingress) | [docker-compose.cloud.yml](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/docker-compose.cloud.yml) |
| Prometheus `/metrics`, `/readyz`, `/healthz`, secret-redacting JSON logs | [src/cli.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/cli.ts), [src/obs/metrics.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/obs/metrics.ts) |
| Browser-safe `dist/index.js` (zero `node:*` imports) | Verified after `npm run build` |
| Arkiv Mainnet (`60138453025`) + Rabdi (`7794095`) + Base/Arbitrum/Optimism presets | [src/network/registry.ts](file:///c:/Users/soumy/Desktop/ethglobal/arkiv-triggers/src/network/registry.ts) |

## Pre-Launch External Sign-Off Steps (Manual / Outward)
1. Confirm final Arkiv Mainnet RPC/WS endpoints & chainId with the Arkiv core team before setting `ARKIV_NETWORK=mainnet`.
2. Commission independent security audit of `src/crypto/kms.ts`, `src/seal.ts`, `src/delivery/http-client.ts`, and `src/crosschain/evm-relayer.ts`.
3. Run 24-hour live Rabdi soak with `ARKIV_ACCESS_KEY` monitoring Prometheus RSS & `opentrigger_arkiv_quota_remaining`.
4. Provision production AWS/GCP KMS keys, separate `WORKER_SEAL_KEY`, and cold operator wallet identity signature (`OPERATOR` + `OPERATOR_SIG`).
5. Publish `arkiv-triggers@1.0.0`, `arkiv-triggers-mcp`, and `n8n-nodes-arkiv-triggers` to npm only after explicit approval.
