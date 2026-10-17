import { createTriggers, DEFAULT_RPC_URL } from "arkiv-triggers";
import { createPublicClient } from "@arkiv-network/sdk";
import { tiramisu } from "@arkiv-network/sdk/chains";
import { http } from "viem";

export const APP_NAME = "trigger-scope";
export const EXPLORER = "https://tiramisu.explorer.arkiv.network";

/**
 * A read-only client. Call it inside useEffect or an event handler, never at module top level.
 * retryCount: 0 makes a rate-limited read fail fast, so the UI can show a message and retry later.
 */
export function makeTriggers() {
  const publicClient = createPublicClient({
    chain: tiramisu,
    transport: http(DEFAULT_RPC_URL, { retryCount: 0 }),
  });
  return createTriggers({ publicClient, app: APP_NAME });
}

export type Triggers = ReturnType<typeof makeTriggers>;
