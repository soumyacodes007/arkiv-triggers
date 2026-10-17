// Turns wallet, RPC and SDK errors into one plain sentence a person can act on.
export function friendlyError(e: unknown): string {
  const err = e as { code?: number | string; shortMessage?: string; message?: string } | undefined
  const raw = (err?.shortMessage ?? err?.message ?? String(e)).split("\n")[0].trim()
  const s = raw.toLowerCase()

  if (err?.code === 4001 || s.includes("user rejected") || s.includes("user denied")) {
    return "You rejected the request in your wallet, so nothing was sent."
  }
  if (s.includes("insufficient funds") || s.includes("insufficient balance") || s.includes("exceeds balance")) {
    return "This wallet has no GLM to pay for the transaction. Get free test GLM from the faucet, then try again."
  }
  if (s.includes("429") || s.includes("rate limit") || s.includes("too many requests") || s.includes("quota")) {
    return "Arkiv is rate-limiting this browser right now. Wait a minute and try again."
  }
  if (s.includes("no wallet") || s.includes("no injected wallet") || s.includes("window.ethereum")) {
    return "No wallet found in this browser. Install MetaMask, or use a session wallet."
  }
  if (s.includes("not found") && s.includes("target")) {
    return "That target entity no longer exists, so the rule cannot be created."
  }
  if (s.includes("failed to fetch") || s.includes("networkerror") || s.includes("network request failed")) {
    return "Could not reach Arkiv. Check your connection and try again."
  }
  return raw.length > 0 ? raw.slice(0, 240) : "Something went wrong. Try again."
}
