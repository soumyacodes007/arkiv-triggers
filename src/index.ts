// OpenTrigger SDK (published as arkiv-triggers): create rules/workflows/monitors, read receipts & workers, watch live.
// The worker lives in "arkiv-triggers/worker" so apps that only write rules/workflows never load it.
// This entrypoint MUST remain browser-safe (zero node:* imports).

export * from "./schema"
export * from "./schema-v2"
export * from "./config"
export {
  evaluateExpr,
  validateExpr,
  renderTemplate,
  resolvePath,
  assertSafeRegex,
  ExprError,
} from "./engine/expr"
export type { CompareOp, ExprPredicate, ExprNode, ExprBounds } from "./engine/expr"
export { createTriggers, operatorVerified, TriggersError, DEFAULT_RPC_URL, DEFAULT_WS_URL } from "./sdk"
export type { Triggers, TriggersOptions, RuleStatus, RuleWithStatus, AuditTrail, WorkerInfo, WatchHandlers } from "./sdk"
export {
  sealForWorker,
  sealForWorkerV2,
  openSealedV2,
  openSealedAny,
  sealKeyProviderFromRaw,
  sealKeyProviderFromWorkerKey,
  SealError,
} from "./seal"
export type { SealAad, SealKeyProvider } from "./seal"
export { verifyWebhook, signWebhook, canonicalWebhookMessage, WEBHOOK_HEADERS, DEFAULT_WEBHOOK_TOLERANCE_SEC } from "./webhook"
export type { WebhookBody, VerifyResult, VerifyWebhookOptions } from "./webhook"
export { toBlock, toDate } from "./time"
export type { BlockClock } from "./time"
export { QueryTimeoutError, QUERY_TIMEOUT_MS, PAGE_LIMIT } from "./query"
export { NETWORKS, ARKIV_EVENTS_ADDRESS, EVM_CHAINS, resolveNetwork, resolveEvmChain, networkToChain } from "./network/registry"
export type { NetworkConfig, NetworkName, EvmChainName, EvmChainPreset, WeightedRpcEndpoint, RecoveryPolicy } from "./network/registry"
export { fromAccountSigner, localKeySigner, toViemAccount } from "./crypto/signer"
export type { SignerProvider } from "./crypto/signer"
export {
  KmsSignerError,
  SECP256K1_N,
  SECP256K1_HALF_N,
  parseDerSignature,
  normalizeLowS,
  recoverSecp256k1Signature,
  AwsKmsSigner,
  GcpKmsSigner,
  VaultTransitSigner,
  TurnkeySigner,
} from "./crypto/kms"
export type { AwsKmsSignerOptions, GcpKmsSignerOptions, VaultTransitSignerOptions, TurnkeySignerOptions } from "./crypto/kms"
export { EvmEventListener } from "./crosschain/evm-listener"
export type { EvmEventRuleConfig, EvmTriggerEvent, EvmLogReader, EvmEventListenerOptions } from "./crosschain/evm-listener"
export { EvmActionRelayer, EvmRelayerError } from "./crosschain/evm-relayer"
export type {
  EvmAllowlistEntry,
  EvmCallRequest,
  EvmCallResult,
  EvmRelayerErrorCode,
  EvmRelayerReader,
  EvmRelayerWallet,
  SafeRelayConfig,
  EvmActionRelayerOptions,
} from "./crosschain/evm-relayer"
export { LocalPolicyEngine } from "./policy/local"
export type { PolicyEngine, PolicyDecision, PolicyDenyCode } from "./policy/interface"
export type { LocalPolicyOptions } from "./policy/local"
export { BoundedCache, BoundedSet } from "./storage/lru"
export type { BoundedCacheOptions } from "./storage/lru"
export { selectFairBatch } from "./coord/fair-queue"
export type { TriggerCandidate, Lease, Coordinator } from "./coord/interface"
export { rendezvousScore, rendezvousRank, shouldClaimAtBlock } from "./coord/onchain-hrw"
export type { ClaimWindowOptions } from "./coord/onchain-hrw"
// Wave 3 (v0.4) browser-safe exports: Gas Tank ledger, Cloud billing policy, signed receipts & Merkle anchoring
export { GasTankLedger, MemoryGasTankStore, CloudBillingPolicyEngine, TIERS, GAS_TANK_SQL, applyMarginWei } from "./policy/gas-tank"
export type {
  TenantTier,
  DepositSource,
  LedgerKind,
  TierConfig,
  GasTankBalance,
  GasTankLedgerEntry,
  GasReservation,
  ReserveResult,
  SettleResult,
  GasTankStore,
  TenantInfo,
  CloudBillingPolicyOptions,
} from "./policy/gas-tank"
export {
  TYPES_ANCHOR,
  ANCHOR_SCHEMA_VERSION,
  MerkleAnchorSchema,
  canonicalReceiptJson,
  hashSignedReceipt,
  createSignedReceipt,
  verifySignedReceipt,
  buildMerkleTree,
  getMerkleProof,
  verifyMerkleProof,
  anchorToCreate,
  parseAnchor,
  MerkleAnchorBatcher,
} from "./receipts/signed"
export type { SignedReceiptPayload, SignedReceipt, AnchorEntity, MerkleTree, AnchorBatchResult } from "./receipts/signed"
