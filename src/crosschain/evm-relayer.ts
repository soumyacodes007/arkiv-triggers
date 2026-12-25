// Cross-chain allowlisted EVM L2 action relayer (`evm.call` action).
// Enforces explicit (chainId, contract, 4-byte selector) allowlists, value & gas caps,
// simulation-before-send, shadow dry-run mode, and direct or Safe multisig proposal relay.
// Browser-safe (zero node:* imports).

import { type Hex, encodeAbiParameters, keccak256 } from "viem"
import type { SignerProvider } from "../crypto/signer"

export type EvmRelayerErrorCode =
  | "CHAIN_NOT_ALLOWED"
  | "TARGET_NOT_ALLOWLISTED"
  | "SELECTOR_NOT_ALLOWLISTED"
  | "VALUE_EXCEEDS_CAP"
  | "GAS_EXCEEDS_CAP"
  | "SIMULATION_REVERTED"
  | "INVALID_CALLDATA"
  | "RELAY_FAILED"

export class EvmRelayerError extends Error {
  constructor(
    public readonly code: EvmRelayerErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "EvmRelayerError"
  }
}

export type EvmAllowlistEntry = {
  chainId: number
  contract: Hex
  selectors: readonly Hex[]
  maxValueWei?: bigint
  maxGasLimit?: bigint
  label?: string
}

export type EvmCallRequest = {
  chainId: number
  to: Hex
  data: Hex
  valueWei?: bigint
  gasLimit?: bigint
  dryRun?: boolean
  metadata?: Record<string, unknown>
}

export type EvmCallResult = {
  ok: boolean
  mode: "direct" | "safe" | "dry_run"
  chainId: number
  to: Hex
  selector: Hex
  txHash?: Hex
  safeTxHash?: Hex
  estimatedGas?: bigint
  simulated: boolean
  error?: string
}

export type EvmRelayerReader = {
  call?: (args: { to: Hex; data: Hex; value?: bigint; account?: Hex }) => Promise<unknown>
  estimateGas?: (args: { to: Hex; data: Hex; value?: bigint; account?: Hex }) => Promise<bigint>
}

export type EvmRelayerWallet = {
  sendTransaction: (args: { to: Hex; data: Hex; value?: bigint; gas?: bigint }) => Promise<Hex>
}

export type SafeRelayConfig = {
  safeAddress: Hex
  serviceUrl: string
  signer: SignerProvider
  fetch?: typeof fetch
  nonce?: number
}

export type EvmActionRelayerOptions = {
  allowlist: readonly EvmAllowlistEntry[]
  defaultMaxGasLimit?: bigint
  simulateFirst?: boolean
  throwOnError?: boolean
  reader?: EvmRelayerReader
  wallet?: EvmRelayerWallet
  safe?: SafeRelayConfig
  fromAddress?: Hex
}

const DEFAULT_MAX_GAS = 500_000n

export class EvmActionRelayer {
  readonly #byChain = new Map<number, Map<string, { entry: EvmAllowlistEntry; selectors: Set<string> }>>()
  readonly #defaultMaxGasLimit: bigint
  readonly #simulateFirst: boolean
  readonly #throwOnError: boolean

  constructor(private readonly opts: EvmActionRelayerOptions) {
    this.#defaultMaxGasLimit = opts.defaultMaxGasLimit ?? DEFAULT_MAX_GAS
    this.#simulateFirst = opts.simulateFirst !== false
    this.#throwOnError = !!opts.throwOnError

    for (const entry of opts.allowlist) {
      let contracts = this.#byChain.get(entry.chainId)
      if (!contracts) {
        contracts = new Map()
        this.#byChain.set(entry.chainId, contracts)
      }
      const key = entry.contract.toLowerCase()
      const existing = contracts.get(key)
      const selectors = existing?.selectors ?? new Set<string>()
      for (const s of entry.selectors) selectors.add(s.slice(0, 10).toLowerCase())
      contracts.set(key, { entry, selectors })
    }
  }

  private validate(req: EvmCallRequest): { selector: Hex; valueWei: bigint; gasLimit: bigint } {
    if (typeof req.data !== "string" || !req.data.startsWith("0x") || req.data.length < 10 || req.data.length % 2 !== 0) {
      throw new EvmRelayerError("INVALID_CALLDATA", "calldata must be valid even-length hex with at least a 4-byte selector")
    }
    const selector = req.data.slice(0, 10).toLowerCase() as Hex
    const chainMap = this.#byChain.get(req.chainId)
    if (!chainMap) {
      throw new EvmRelayerError("CHAIN_NOT_ALLOWED", `chainId ${req.chainId} is not in relayer allowlist`)
    }
    const target = chainMap.get(req.to.toLowerCase())
    if (!target) {
      throw new EvmRelayerError("TARGET_NOT_ALLOWLISTED", `contract ${req.to} is not allowlisted on chain ${req.chainId}`)
    }
    if (!target.selectors.has(selector)) {
      throw new EvmRelayerError(
        "SELECTOR_NOT_ALLOWLISTED",
        `selector ${selector} is not allowlisted for ${req.to} on chain ${req.chainId}`,
      )
    }
    const valueWei = req.valueWei ?? 0n
    const maxValue = target.entry.maxValueWei ?? 0n
    if (valueWei > maxValue) {
      throw new EvmRelayerError("VALUE_EXCEEDS_CAP", `value ${valueWei} exceeds cap ${maxValue}`)
    }
    const maxGas = target.entry.maxGasLimit ?? this.#defaultMaxGasLimit
    const gasLimit = req.gasLimit ?? maxGas
    if (gasLimit > maxGas) {
      throw new EvmRelayerError("GAS_EXCEEDS_CAP", `gasLimit ${gasLimit} exceeds cap ${maxGas}`)
    }
    return { selector, valueWei, gasLimit }
  }

  private computeSafeTxHash(req: EvmCallRequest, valueWei: bigint, nonce: number): Hex {
    const encoded = encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes" },
        { type: "uint256" },
      ],
      [BigInt(req.chainId), this.opts.safe!.safeAddress, req.to, valueWei, req.data, BigInt(nonce)],
    )
    return keccak256(encoded)
  }

  async execute(req: EvmCallRequest): Promise<EvmCallResult> {
    const selectorFallback = (typeof req.data === "string" && req.data.length >= 10 ? req.data.slice(0, 10).toLowerCase() : "0x00000000") as Hex
    const fail = (err: EvmRelayerError, simulated = false): EvmCallResult => {
      if (this.#throwOnError) throw err
      return {
        ok: false,
        mode: req.dryRun ? "dry_run" : this.opts.safe ? "safe" : "direct",
        chainId: req.chainId,
        to: req.to,
        selector: selectorFallback,
        simulated,
        error: `${err.code}: ${err.message}`,
      }
    }

    let validated: { selector: Hex; valueWei: bigint; gasLimit: bigint }
    try {
      validated = this.validate(req)
    } catch (e) {
      if (e instanceof EvmRelayerError) return fail(e, false)
      throw e
    }

    let simulated = false
    let estimatedGas: bigint | undefined
    if (this.#simulateFirst || req.dryRun) {
      if (this.opts.reader?.call) {
        try {
          await this.opts.reader.call({
            to: req.to,
            data: req.data,
            value: validated.valueWei,
            ...(this.opts.fromAddress ? { account: this.opts.fromAddress } : {}),
          })
          simulated = true
        } catch (e) {
          return fail(new EvmRelayerError("SIMULATION_REVERTED", (e as Error).message), true)
        }
      }
      if (this.opts.reader?.estimateGas) {
        try {
          estimatedGas = await this.opts.reader.estimateGas({
            to: req.to,
            data: req.data,
            value: validated.valueWei,
            ...(this.opts.fromAddress ? { account: this.opts.fromAddress } : {}),
          })
          simulated = true
        } catch (e) {
          return fail(new EvmRelayerError("SIMULATION_REVERTED", (e as Error).message), true)
        }
      }
    }

    if (req.dryRun) {
      return {
        ok: true,
        mode: "dry_run",
        chainId: req.chainId,
        to: req.to,
        selector: validated.selector,
        estimatedGas,
        simulated,
      }
    }

    if (this.opts.safe) {
      const safe = this.opts.safe
      const nonce = safe.nonce ?? 0
      const safeTxHash = this.computeSafeTxHash(req, validated.valueWei, nonce)
      const signature = await safe.signer.signMessage({ message: { raw: safeTxHash } })
      const fetchFn = safe.fetch ?? globalThis.fetch
      const url = `${safe.serviceUrl.replace(/\/$/, "")}/api/v1/safes/${safe.safeAddress}/multisig-transactions/`
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: req.to,
          value: validated.valueWei.toString(),
          data: req.data,
          operation: 0,
          safeTxGas: (estimatedGas ?? validated.gasLimit).toString(),
          nonce,
          contractTransactionHash: safeTxHash,
          sender: safe.signer.address,
          signature,
          origin: "opentrigger",
        }),
      })
      await res.body?.cancel().catch(() => {})
      if (!res.ok) {
        return fail(new EvmRelayerError("RELAY_FAILED", `Safe Transaction Service returned HTTP ${res.status}`), simulated)
      }
      return {
        ok: true,
        mode: "safe",
        chainId: req.chainId,
        to: req.to,
        selector: validated.selector,
        safeTxHash,
        estimatedGas,
        simulated,
      }
    }

    if (!this.opts.wallet) {
      return fail(new EvmRelayerError("RELAY_FAILED", "no direct wallet or Safe relay configured"), simulated)
    }
    try {
      const txHash = await this.opts.wallet.sendTransaction({
        to: req.to,
        data: req.data,
        value: validated.valueWei,
        gas: estimatedGas ?? validated.gasLimit,
      })
      return {
        ok: true,
        mode: "direct",
        chainId: req.chainId,
        to: req.to,
        selector: validated.selector,
        txHash,
        estimatedGas,
        simulated,
      }
    } catch (e) {
      return fail(new EvmRelayerError("RELAY_FAILED", (e as Error).message), simulated)
    }
  }
}
