// Decoupled EVM SignerProvider abstraction (compatible with env keys, KMS, Vault, Turnkey).
// Browser-safe (zero node:* imports).

import type { Hex, LocalAccount } from "viem"
import { privateKeyToAccount } from "viem/accounts"

export interface SignerProvider {
  readonly address: Hex
  signMessage(args: { message: string }): Promise<Hex>
  /** Optional local viem account (present for LocalEnvSigner, omitted for remote KMS signers). */
  readonly account?: LocalAccount
}

export function fromAccountSigner(account: LocalAccount): SignerProvider {
  return {
    address: account.address,
    account,
    signMessage: ({ message }) => account.signMessage({ message }),
  }
}

export function localKeySigner(privateKey: Hex): SignerProvider {
  return fromAccountSigner(privateKeyToAccount(privateKey))
}
