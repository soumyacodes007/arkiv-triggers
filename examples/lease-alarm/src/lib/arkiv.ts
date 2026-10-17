"use client";

// Everything that talks to Arkiv or to the wallet lives here. Only client components import it.
import { createPublicClient, createWalletClient, ExpirationTime, str } from "@arkiv-network/sdk";
import { tiramisu } from "@arkiv-network/sdk/chains";
import {
  createTriggers,
  DEFAULT_RPC_URL,
  sealForWorker,
  type BlockClock,
  type Triggers,
  type WorkerInfo,
} from "arkiv-triggers";
import { custom, fallback, http, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export const APP = "private-pager";
/** The Arkiv RPC the browser reads from first. The /api/arkiv relay is the fallback. */
export const DIRECT_RPC = DEFAULT_RPC_URL;
export const FAUCET_URL = "https://hub.arkiv.network/faucet";
export const BOT_URL = "https://t.me/arku678_bot";
export const BLOCK_SECONDS = 2;
const CHAIN_ID_HEX = "0x7614d1";

// The message is public (it sits in the rule payload), so it names no one and says nothing personal.
export const RULE_MESSAGE = "Private Pager: {rule} is due ({time}). Open the app to see what it is.";

type Eth = { request(args: { method: string; params?: unknown[] }): Promise<unknown> };

declare global {
  interface Window {
    ethereum?: Eth;
  }
}

export type Wallet = ReturnType<typeof createWalletClient>;
export type Session = { kind: "metamask" | "session"; address: Hex; wallet: Wallet; triggers: Triggers };
export type SavedTelegram = { sealed: string; last4: string; worker: Hex };
export type Clock = BlockClock & { fetchedAt: number };

export const LIFETIMES = [
  { id: "120", label: "2 min", seconds: 120 },
  { id: "600", label: "10 min", seconds: 600 },
  { id: "86400", label: "1 day", seconds: 86_400 },
];

export const EARLY = [
  { id: "0", label: "No early reminder", blocks: 0 },
  { id: "30", label: "1 min early", blocks: 30 },
  { id: "1800", label: "1 hour early", blocks: 1800 },
];

let reader: ReturnType<typeof createPublicClient> | undefined;

/**
 * Read-only client. Reads go straight to Arkiv; only when Arkiv rate-limits this browser does the
 * request go through the server relay. Created on first use, in the browser only.
 */
export function readClient() {
  if (!reader) {
    const relay = `${window.location.origin}/api/arkiv`;
    reader = createPublicClient({
      chain: tiramisu,
      transport: fallback([http(DIRECT_RPC, { retryCount: 0 }), http(relay, { retryCount: 0 })], { retryCount: 0 }),
    });
  }
  return reader;
}

/** Triggers without a wallet: enough to list workers, rules and receipts. */
export function readTriggers() {
  return createTriggers({ publicClient: readClient(), app: APP });
}


/** Asks MetaMask for an account, switches to Arkiv Tiramisu (adding it if needed), and builds the wallet. */
export async function connectWallet(): Promise<Session> {
  const eth = window.ethereum;
  if (!eth) throw new Error("No wallet found. Install MetaMask, then reload this page.");
  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as Hex[];
  const address = accounts[0];
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_ID_HEX }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: CHAIN_ID_HEX,
          chainName: "Arkiv Tiramisu",
          nativeCurrency: { name: "GLM", symbol: "GLM", decimals: 18 },
          rpcUrls: [DEFAULT_RPC_URL],
          blockExplorerUrls: ["https://tiramisu.explorer.arkiv.network"],
        },
      ],
    });
  }
  const wallet = createWalletClient({
    chain: tiramisu,
    transport: custom(eth as unknown as Parameters<typeof custom>[0]),
    account: address,
  });
  return { kind: "metamask", address, wallet, triggers: createTriggers({ wallet, publicClient: readClient(), app: APP }) };
}

// ---- Session wallet -------------------------------------------------------------------------------
// A throwaway testnet key made in this browser. It is kept in localStorage so the wallet survives a
// reload. TESTNET ONLY: anything in localStorage is readable by any script on this origin, so never
// fund it with real value.

const SESSION_KEY = "private-pager.session-key.v1";

export function loadSessionKey(): Hex | undefined {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    return raw && /^0x[0-9a-fA-F]{64}$/.test(raw) ? (raw as Hex) : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the stored key, or makes one. `persisted` is false when storage is blocked. */
export function getOrCreateSessionKey(): { key: Hex; persisted: boolean } {
  const existing = loadSessionKey();
  if (existing) return { key: existing, persisted: true };
  const key = generatePrivateKey();
  try {
    window.localStorage.setItem(SESSION_KEY, key);
    return { key, persisted: true };
  } catch {
    return { key, persisted: false };
  }
}

export function forgetSessionKey() {
  try {
    window.localStorage.removeItem(SESSION_KEY);
  } catch {
    // Nothing stored, nothing to forget.
  }
}

export function connectSessionWallet(): Session {
  const account = privateKeyToAccount(getOrCreateSessionKey().key);
  const wallet = createWalletClient({ chain: tiramisu, transport: http(DIRECT_RPC, { retryCount: 0 }), account });
  return {
    kind: "session",
    address: account.address,
    wallet,
    triggers: createTriggers({ wallet, publicClient: readClient(), app: APP }),
  };
}

/** Online workers that can send Telegram messages. Only these can open a sealed chat code. */
export function telegramWorkers(workers: WorkerInfo[]): WorkerInfo[] {
  return workers.filter((w) => w.online && w.actions.includes("telegram") && !!w.sealKey);
}

/** The worker the saved chat code was sealed to, if it is online right now. */
export function sendWorkerFor(workers: WorkerInfo[] | undefined, saved: SavedTelegram | undefined) {
  if (!workers || !saved) return undefined;
  return telegramWorkers(workers).find((w) => w.worker.toLowerCase() === saved.worker.toLowerCase());
}

/** Seals the chat code in the browser. The plain code is never stored or sent anywhere. */
export function sealChat(code: string, worker: WorkerInfo): SavedTelegram {
  const plain = code.trim();
  return {
    sealed: sealForWorker(plain, worker.sealKey),
    last4: plain.slice(-4),
    worker: worker.worker,
  };
}

// Local storage holds only per-browser conveniences: the sealed chat, its last 4 digits, and the
// labels the user gives their reminders. Every access is guarded: private windows can block it.
export const TG_KEY = "private-pager.telegram.v1";
export const LABEL_KEY = "private-pager.labels.v1";

// Components read storage with useSyncExternalStore, so they re-render on change without an effect.
const storageListeners = new Set<() => void>();

export function subscribeStorage(callback: () => void) {
  storageListeners.add(callback);
  window.addEventListener("storage", callback);
  return () => {
    storageListeners.delete(callback);
    window.removeEventListener("storage", callback);
  };
}

function notifyStorage() {
  storageListeners.forEach((cb) => cb());
}

/** The raw stored string: a stable value, so it is safe as a snapshot. */
export function readRaw(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function parseTelegram(raw: string | null): SavedTelegram | undefined {
  try {
    return raw ? (JSON.parse(raw) as SavedTelegram) : undefined;
  } catch {
    return undefined;
  }
}

export function parseLabels(raw: string | null): Record<string, string> {
  try {
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage is blocked: the app still works for this session.
  }
  notifyStorage();
}

export const loadTelegram = () => readJson<SavedTelegram | undefined>(TG_KEY, undefined);
export const saveTelegram = (v: SavedTelegram) => writeJson(TG_KEY, v);
export function clearTelegram() {
  try {
    window.localStorage.removeItem(TG_KEY);
  } catch {
    // Nothing to clear.
  }
  notifyStorage();
}
export const loadLabels = () => readJson<Record<string, string>>(LABEL_KEY, {});
export const saveLabel = (ruleKey: string, label: string) =>
  writeJson(LABEL_KEY, { ...loadLabels(), [ruleKey]: label });

/** The date a block is expected at, from one clock read taken at `clock.fetchedAt`. */
export function blockDate(clock: Clock, block: bigint): Date {
  return new Date(clock.fetchedAt + Number(block - clock.block) * BLOCK_SECONDS * 1000);
}

/** The block the chain is at now, estimated from one clock read and the time since. */
export function currentBlock(clock: Clock, now: number): bigint {
  const elapsedBlocks = Math.max(0, now - clock.fetchedAt) / (BLOCK_SECONDS * 1000);
  return clock.block + BigInt(Math.floor(elapsedBlocks));
}

export type ReminderPlan =
  | { mode: "date"; date: Date }
  | { mode: "timer"; lifetimeSeconds: number; earlyBlocks: number };

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Creates a Telegram reminder rule. The rule is public, so its name is generic and its message is
 * fixed; the chat is only the sealed code, which only `worker` can open.
 */
export async function createReminder(args: {
  session: Session;
  plan: ReminderPlan;
  chat: string;
  worker: Hex;
}) {
  const { session, plan, chat, worker } = args;
  const name = `Reminder ${randomId()}`;
  const base = { name, action: "telegram" as const, message: RULE_MESSAGE, chat, worker, retries: 3, app: APP };

  if (plan.mode === "date") {
    const fireAt = await session.triggers.toBlock(plan.date);
    const clock = await session.triggers.clock();
    if (fireAt <= clock.block) throw new Error("Pick a time in the future.");
    const res = await session.triggers.createRule({ ...base, trigger: { on: "block", fireAt } });
    return { ...res, name };
  }

  // A timer: a short-lived entity, then a rule that fires when it expires (minus the early offset).
  const { entityKey } = await session.wallet.createEntity({
    payload: new TextEncoder().encode("private pager timer"),
    contentType: "text/plain",
    attributes: { type: str("privatepager.timer"), app: str(APP) },
    expires: ExpirationTime.fromSeconds(plan.lifetimeSeconds),
  });
  // A read right after a write can still miss it (arkiv-triggers friction #5), and createRule reads the
  // target to check it exists, so wait until the new entity is visible.
  for (let i = 0; i < 15; i++) {
    try {
      await session.triggers.reader.getEntity(entityKey);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const res = await session.triggers.createRule({
    ...base,
    trigger: { on: "expire", target: entityKey, offset: BigInt(plan.earlyBlocks) },
  });
  return { ...res, name, timerKey: entityKey };
}
