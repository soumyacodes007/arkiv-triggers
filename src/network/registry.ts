// NetworkConfig registry replacing hardcoded Tiramisu constants across SDK and worker.
// SDK 1.0.1 defaults to Rabdi (chainId: 7794095); Tiramisu remains defined via defineChain for legacy references.
// Browser-safe (zero node:* imports).

import { rabdi } from "@arkiv-network/sdk/chains"
import { defineChain, type Chain, type Hex } from "viem"

export const ARKIV_EVENTS_ADDRESS = "0x4400000000000000000000000000000000000044" as const

export type WeightedRpcEndpoint = {
  url: string
  wsUrl?: string
  accessKey?: string
  /** Relative routing weight (1-100); penalized dynamically on 429/5xx. */
  weight: number
}

export type RecoveryPolicy = {
  enabled: boolean
  /** Do not attempt to replay blocks older than this threshold. */
  maxBlockAge: bigint
  /** Maximum missed blocks processed per background recovery step. */
  maxBlocksPerRun: number
  /** Maximum block span per recovery chunk. */
  batchSizeBlocks: bigint
}

export type NetworkConfig = {
  slug: string
  name: string
  chainId: number
  rpcUrls: WeightedRpcEndpoint[]
  eventsAddress: Hex
  blockTimeMs: number
  confirmationBlocks: number
  maxLogRangeBlocks: bigint
  explorerUrl?: string
  faucetUrl?: string
  recovery: RecoveryPolicy
}

export type NetworkName = "mainnet" | "rabdi" | "tiramisu"

const DEFAULT_RECOVERY: RecoveryPolicy = {
  enabled: true,
  maxBlockAge: 2_000n,
  maxBlocksPerRun: 50,
  batchSizeBlocks: 100n,
}

export const NETWORKS: Record<NetworkName, NetworkConfig> = {
  mainnet: {
    slug: "arkiv-mainnet",
    name: "Arkiv Mainnet",
    chainId: 60138453025,
    rpcUrls: [
      {
        url: "https://rpc.mainnet.arkiv.network",
        wsUrl: "wss://rpc.mainnet.arkiv.network",
        weight: 100,
      },
    ],
    eventsAddress: ARKIV_EVENTS_ADDRESS,
    blockTimeMs: 2_000,
    confirmationBlocks: 4,
    maxLogRangeBlocks: 5_000n,
    explorerUrl: "https://explorer.arkiv.network",
    recovery: {
      enabled: true,
      maxBlockAge: 4_000n,
      maxBlocksPerRun: 50,
      batchSizeBlocks: 100n,
    },
  },
  rabdi: {
    slug: "arkiv-rabdi",
    name: "Arkiv Rabdi Testnet",
    chainId: 7794095,
    rpcUrls: [
      {
        url: "https://rpc.rabdi.db-chain.testnet.arkiv.network",
        wsUrl: "wss://rpc.rabdi.db-chain.testnet.arkiv.network",
        weight: 100,
      },
    ],
    eventsAddress: ARKIV_EVENTS_ADDRESS,
    blockTimeMs: 2_000,
    confirmationBlocks: 2,
    maxLogRangeBlocks: 10_000n,
    explorerUrl: "https://rabdi.explorer.arkiv.network",
    faucetUrl: "https://hub.arkiv.network/faucet",
    recovery: { ...DEFAULT_RECOVERY },
  },
  tiramisu: {
    slug: "arkiv-tiramisu",
    name: "Arkiv Tiramisu Testnet",
    chainId: 7738577,
    rpcUrls: [
      {
        url: "https://rpc.tiramisu.db-chain.testnet.arkiv.network",
        wsUrl: "wss://rpc.tiramisu.db-chain.testnet.arkiv.network",
        weight: 100,
      },
    ],
    eventsAddress: ARKIV_EVENTS_ADDRESS,
    blockTimeMs: 2_000,
    confirmationBlocks: 2,
    maxLogRangeBlocks: 10_000n,
    explorerUrl: "https://tiramisu.explorer.arkiv.network",
    faucetUrl: "https://hub.arkiv.network/faucet",
    recovery: { ...DEFAULT_RECOVERY },
  },
}

/** Resolves a preset name or custom NetworkConfig. Defaults to "rabdi" (SDK 1.0.1 default testnet). */
export function resolveNetwork(input?: NetworkName | NetworkConfig): NetworkConfig {
  if (!input) return NETWORKS.rabdi
  if (typeof input === "string") {
    const preset = NETWORKS[input]
    if (!preset) throw new Error(`Unknown Arkiv network "${input}". Expected one of: ${Object.keys(NETWORKS).join(", ")}`)
    return preset
  }
  return input
}

/** Converts a NetworkConfig into a viem Chain definition (uses SDK 1.0.1 `rabdi()` preset when applicable). */
export function networkToChain(cfg: NetworkConfig, accessKey?: string): Chain {
  if (cfg.slug === "arkiv-rabdi" && cfg.rpcUrls[0]?.url === NETWORKS.rabdi.rpcUrls[0].url) {
    return rabdi({ accessKey: accessKey ?? cfg.rpcUrls[0]?.accessKey ?? "" })
  }
  const httpUrls = cfg.rpcUrls.map((e) => e.url)
  const wsUrls = cfg.rpcUrls.flatMap((e) => (e.wsUrl ? [e.wsUrl] : []))
  return defineChain({
    id: cfg.chainId,
    name: cfg.name,
    nativeCurrency: { name: "GLM", symbol: "GLM", decimals: 18 },
    rpcUrls: {
      default: {
        http: httpUrls,
        ...(wsUrls.length ? { webSocket: wsUrls } : {}),
      },
    },
    ...(cfg.explorerUrl ? { blockExplorers: { default: { name: "Arkiv Explorer", url: cfg.explorerUrl } } } : {}),
    testnet: cfg.slug !== "arkiv-mainnet",
  })
}

export type EvmChainPreset = {
  slug: string
  name: string
  chainId: number
  defaultRpcUrl: string
  blockTimeMs: number
  confirmationBlocks: number
  maxLogRangeBlocks: bigint
  explorerUrl: string
  testnet?: boolean
}

export type EvmChainName = "base" | "arbitrum" | "optimism" | "base-sepolia"

/** Ethereum Economic Zone (EEZ) EVM L2 presets for cross-chain `evm.event` and `evm.call`. */
export const EVM_CHAINS: Record<EvmChainName, EvmChainPreset> = {
  base: {
    slug: "base",
    name: "Base",
    chainId: 8453,
    defaultRpcUrl: "https://mainnet.base.org",
    blockTimeMs: 2_000,
    confirmationBlocks: 5,
    maxLogRangeBlocks: 2_000n,
    explorerUrl: "https://basescan.org",
  },
  arbitrum: {
    slug: "arbitrum",
    name: "Arbitrum One",
    chainId: 42161,
    defaultRpcUrl: "https://arb1.arbitrum.io/rpc",
    blockTimeMs: 250,
    confirmationBlocks: 20,
    maxLogRangeBlocks: 2_000n,
    explorerUrl: "https://arbiscan.io",
  },
  optimism: {
    slug: "optimism",
    name: "Optimism",
    chainId: 10,
    defaultRpcUrl: "https://mainnet.optimism.io",
    blockTimeMs: 2_000,
    confirmationBlocks: 5,
    maxLogRangeBlocks: 2_000n,
    explorerUrl: "https://optimistic.etherscan.io",
  },
  "base-sepolia": {
    slug: "base-sepolia",
    name: "Base Sepolia",
    chainId: 84532,
    defaultRpcUrl: "https://sepolia.base.org",
    blockTimeMs: 2_000,
    confirmationBlocks: 2,
    maxLogRangeBlocks: 2_000n,
    explorerUrl: "https://sepolia.basescan.org",
    testnet: true,
  },
}

export function resolveEvmChain(nameOrId: EvmChainName | number | string): EvmChainPreset {
  if (typeof nameOrId === "number") {
    const found = Object.values(EVM_CHAINS).find((c) => c.chainId === nameOrId)
    if (!found) throw new Error(`Unknown EVM chainId ${nameOrId}`)
    return found
  }
  const key = nameOrId.toLowerCase() as EvmChainName
  const byName = EVM_CHAINS[key]
  if (byName) return byName
  const asNum = Number(nameOrId)
  if (Number.isInteger(asNum)) {
    const found = Object.values(EVM_CHAINS).find((c) => c.chainId === asNum)
    if (found) return found
  }
  throw new Error(`Unknown EVM chain "${nameOrId}". Expected one of: ${Object.keys(EVM_CHAINS).join(", ")}`)
}
