// OpenTrigger SDK (published as arkiv-triggers): create rules, read receipts and workers, watch them live.
// The worker lives in "arkiv-triggers/worker" so apps that only write rules never load it.
// This entrypoint MUST remain browser-safe (zero node:* imports).

export * from "./schema"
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
export { QueryTimeoutError, QUERY_TIMEOUT_MS } from "./query"
export { NETWORKS, ARKIV_EVENTS_ADDRESS, resolveNetwork, networkToChain } from "./network/registry"
export type { NetworkConfig, NetworkName, WeightedRpcEndpoint, RecoveryPolicy } from "./network/registry"
export { LocalPolicyEngine } from "./policy/local"
export type { PolicyEngine, PolicyDecision, PolicyDenyCode } from "./policy/interface"
export type { LocalPolicyOptions } from "./policy/local"
export { BoundedCache, BoundedSet } from "./storage/lru"
export type { BoundedCacheOptions } from "./storage/lru"
