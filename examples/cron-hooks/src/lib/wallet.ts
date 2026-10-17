// Injected wallet (MetaMask and friends) via window.ethereum, plus switching to Arkiv Tiramisu.
// Client only. Keys never leave the wallet: the app only ever asks it to sign.

export type Eip1193 = {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>
  on?: (event: string, cb: (...args: unknown[]) => void) => void
  removeListener?: (event: string, cb: (...args: unknown[]) => void) => void
}

declare global {
  interface Window {
    ethereum?: Eip1193
  }
}

export const CHAIN_ID_HEX = "0x7614d1" // Arkiv Tiramisu, chain id 7738577

export function getEthereum(): Eip1193 | undefined {
  return typeof window === "undefined" ? undefined : window.ethereum
}

/** Asks for accounts, then switches to Arkiv Tiramisu (adding it first if the wallet lacks it). */
export async function connectWallet(): Promise<{ eth: Eip1193; address: `0x${string}` }> {
  const eth = getEthereum()
  if (!eth) throw new Error("No wallet found. Install MetaMask or another injected wallet.")
  const [address] = (await eth.request({ method: "eth_requestAccounts" })) as string[]
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_ID_HEX }] })
  } catch (e) {
    if ((e as { code?: number } | undefined)?.code !== 4902) throw e
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: CHAIN_ID_HEX,
          chainName: "Arkiv Tiramisu",
          nativeCurrency: { name: "GLM", symbol: "GLM", decimals: 18 },
          rpcUrls: ["https://rpc.tiramisu.db-chain.testnet.arkiv.network"],
          blockExplorerUrls: ["https://tiramisu.explorer.arkiv.network"],
        },
      ],
    })
  }
  return { eth, address: address as `0x${string}` }
}
