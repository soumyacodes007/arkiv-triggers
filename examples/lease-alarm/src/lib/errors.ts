// Turns the errors the wallet, the SDK and the RPC produce into a sentence a person can act on.
export function friendlyError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: unknown } | null)?.code;

  if (code === 4001 || /user (rejected|denied)|rejected the request|cancelled/i.test(raw)) {
    return "You cancelled that in your wallet. Nothing was sent.";
  }
  if (/insufficient funds|exceeds (the )?balance|not enough (funds|balance)/i.test(raw)) {
    return "This wallet has no GLM to pay the network fee. Get free test GLM from the faucet, then try again.";
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(raw)) {
    return "Arkiv is rate-limiting requests right now. Wait a few seconds and try again.";
  }
  if (/no telegram worker/i.test(raw)) {
    return "No Telegram worker is online, so reminders cannot be sent right now.";
  }
  if (/failed to fetch|networkerror|network request failed|could not reach|timed out/i.test(raw)) {
    return "Could not reach Arkiv. Check your connection and try again.";
  }
  if (/relay is not configured/i.test(raw)) {
    return "The server relay is not configured. Direct reads still work.";
  }
  // Long technical messages are not useful to a person; keep short, plain ones.
  return raw.length > 160 ? "Something went wrong. Try again in a moment." : raw;
}
