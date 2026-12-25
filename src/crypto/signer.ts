// Decoupled EVM SignerProvider abstraction (compatible with env keys, KMS, Vault, Turnkey).
// Browser-safe (zero node:* imports).

import type { Hex, LocalAccount, TransactionSerializable } from "viem"
import { privateKeyToAccount, toAccount } from "viem/accounts"

export interface SignerProvider {
  readonly address: Hex
  signMessage(args: { message: string | { raw: Hex | Uint8Array } }): Promise<Hex>
  signHash?(hash: Hex): Promise<Hex>
  signTransaction?(tx: TransactionSerializable): Promise<Hex>
  signTypedData?(typedData: Record<string, unknown>): Promise<Hex>
  /** Optional local viem account (present for LocalEnvSigner, omitted for remote KMS signers). */
  readonly account?: LocalAccount
}

export function fromAccountSigner(account: LocalAccount): SignerProvider {
  return {
    address: account.address,
    account,
    signMessage: ({ message }) => account.signMessage({ message }),
    signHash: account.sign ? (hash) => account.sign!({ hash }) : undefined,
    signTransaction: (tx) => account.signTransaction(tx),
    signTypedData: (typedData) => account.signTypedData(typedData as any),
  }
}

export function localKeySigner(privateKey: Hex): SignerProvider {
  return fromAccountSigner(privateKeyToAccount(privateKey))
}

/**
 * Adapts any remote SignerProvider (AWS KMS, GCP KMS, Vault Transit, Turnkey) into a viem LocalAccount
 * without ever exposing a raw secp256k1 private key in memory.
 */
export function toViemAccount(signer: SignerProvider): LocalAccount {
  if (signer.account) return signer.account
  return toAccount({
    address: signer.address,
    async signMessage({ message }) {
      return signer.signMessage({ message })
    },
    async signTransaction(transaction) {
      if (!signer.signTransaction) {
        throw new Error(`SignerProvider for ${signer.address} does not implement signTransaction`)
      }
      return signer.signTransaction(transaction)
    },
    async signTypedData(typedData) {
      if (!signer.signTypedData) {
        throw new Error(`SignerProvider for ${signer.address} does not implement signTypedData`)
      }
      return signer.signTypedData(typedData as Record<string, unknown>)
    },
    ...(signer.signHash
      ? {
          async sign({ hash }: { hash: Hex }) {
            return signer.signHash!(hash)
          },
        }
      : {}),
  })
}
