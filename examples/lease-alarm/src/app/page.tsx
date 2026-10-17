"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Receipt, WorkerInfo } from "arkiv-triggers";
import {
  LABEL_KEY,
  TG_KEY,
  clearTelegram,
  connectSessionWallet,
  connectWallet,
  forgetSessionKey,
  parseLabels,
  parseTelegram,
  readClient,
  readRaw,
  readTriggers,
  saveTelegram,
  sendWorkerFor,
  subscribeStorage,
  telegramWorkers,
  type SavedTelegram,
  type Session,
} from "@/lib/arkiv";
import { friendlyError } from "@/lib/errors";
import { Reminders } from "@/components/reminders";
import { ReminderForm } from "@/components/reminder-form";
import { TelegramSetup } from "@/components/telegram-setup";
import { Toasts, type Toast, type ToastInput } from "@/components/toasts";
import { WalletPanel } from "@/components/wallet-panel";

const WORKER_REFRESH_MS = 60_000;
const BALANCE_REFRESH_MS = 20_000;

const subscribeNothing = () => () => undefined;
const noStoredValue = () => null;

export default function Home() {
  const [session, setSession] = useState<Session>();
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string>();
  // Browser-only values come from useSyncExternalStore, which needs no effect and matches the server render.
  const hasBrowserWallet = useSyncExternalStore(subscribeNothing, () => !!window.ethereum, () => false);
  const telegramRaw = useSyncExternalStore(subscribeStorage, () => readRaw(TG_KEY), noStoredValue);
  const labelsRaw = useSyncExternalStore(subscribeStorage, () => readRaw(LABEL_KEY), noStoredValue);
  const telegram = useMemo<SavedTelegram | undefined>(() => parseTelegram(telegramRaw), [telegramRaw]);
  const labels = useMemo(() => parseLabels(labelsRaw), [labelsRaw]);
  const [balance, setBalance] = useState<bigint>();
  const [balanceError, setBalanceError] = useState<string>();
  const [workers, setWorkers] = useState<WorkerInfo[]>();
  const [workersError, setWorkersError] = useState<string>();
  const [refreshKey, setRefreshKey] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);

  // Online workers, refreshed so a worker that goes offline is shown.
  useEffect(() => {
    let alive = true;
    const load = () =>
      readTriggers()
        .listWorkers()
        .then((w) => {
          if (!alive) return;
          setWorkers(w);
          setWorkersError(undefined);
        })
        .catch((e) => {
          if (alive) setWorkersError(friendlyError(e));
        });
    void load();
    const id = setInterval(load, WORKER_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  // The GLM balance, so a wallet with none is told before it tries to create a rule.
  useEffect(() => {
    if (!session) return;
    let alive = true;
    const read = () =>
      readClient()
        .getBalance({ address: session.address })
        .then((b) => {
          if (!alive) return;
          setBalance(b);
          setBalanceError(undefined);
        })
        .catch((e) => {
          if (alive) setBalanceError(friendlyError(e));
        });
    void read();
    const id = setInterval(read, BALANCE_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [session]);

  const pushToast = useCallback((n: ToastInput) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { ...n, id }]);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // A receipt from the watch: a reminder fired (or failed).
  const onFired = useCallback(
    (r: Receipt) => {
      if (r.status === "ok") {
        const msg = r.result.messageId !== undefined ? ` Telegram message #${r.result.messageId}.` : "";
        pushToast({ tone: "ok", title: "Reminder sent to your Telegram", body: `It fired on time.${msg}` });
      } else if (r.status === "failed") {
        pushToast({ tone: "warn", title: "A reminder failed", body: r.reason || "The worker could not deliver it." });
      } else {
        pushToast({ tone: "info", title: "A reminder was skipped", body: r.reason || "Its target no longer existed." });
      }
    },
    [pushToast],
  );

  const sendWorker = sendWorkerFor(workers, telegram);
  // Linking seals to any online Telegram worker; sending needs the one the code was sealed to.
  const anyTelegramWorker = workers ? telegramWorkers(workers)[0] : undefined;

  function connectMetaMask() {
    setConnecting(true);
    setConnectError(undefined);
    setBalance(undefined);
    connectWallet()
      .then(setSession)
      .catch((e) => setConnectError(friendlyError(e)))
      .finally(() => setConnecting(false));
  }

  function useSessionWallet() {
    setConnectError(undefined);
    setBalance(undefined);
    try {
      setSession(connectSessionWallet());
    } catch (e) {
      setConnectError(friendlyError(e));
    }
  }

  function disconnect() {
    setSession(undefined);
    setBalance(undefined);
  }

  function forget() {
    forgetSessionKey();
    disconnect();
    pushToast({ tone: "info", title: "Session wallet forgotten", body: "Its key is deleted from this browser." });
  }

  function linkTelegram(s: SavedTelegram) {
    saveTelegram(s);
    pushToast({ tone: "ok", title: "Telegram linked", body: "Your chat code is sealed to the worker." });
  }

  function unlinkTelegram() {
    clearTelegram();
  }

  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:border-3 focus:border-black focus:bg-yellow focus:p-2 focus:font-bold"
      >
        Skip to content
      </a>

      <div className="mx-auto max-w-5xl space-y-10 px-4 py-8 sm:px-6">
        <header className="brut flex flex-col gap-5 p-5 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-3">
            <p className="pill bg-pink">Private pillar</p>
            <h1 className="text-4xl font-bold uppercase leading-none sm:text-6xl">Private Pager</h1>
            <p className="max-w-xl font-medium">
              Personal reminders, delivered to your Telegram. The rules are public on Arkiv, but nothing personal is in them.
            </p>
          </div>
        </header>

        <main id="main" className="space-y-10">
          <WalletPanel
            session={session}
            balance={balance}
            balanceError={balanceError}
            hasBrowserWallet={hasBrowserWallet}
            connecting={connecting}
            error={connectError}
            onMetaMask={connectMetaMask}
            onSession={useSessionWallet}
            onDisconnect={disconnect}
            onForget={forget}
          />

          {workersError && (
            <p role="alert" className="brut bg-pink p-4 font-bold">
              {workersError}
            </p>
          )}

          <TelegramSetup
            workers={workers}
            worker={anyTelegramWorker}
            saved={telegram}
            onSaved={linkTelegram}
            onUnlink={unlinkTelegram}
          />

          <ReminderForm
            session={session}
            balance={balance}
            telegram={telegram}
            sendWorker={sendWorker}
            onNotice={pushToast}
            onCreated={() => setRefreshKey((k) => k + 1)}
          />

          <Reminders
            session={session}
            labels={labels}
            refreshKey={refreshKey}
            onFired={onFired}
            onNotice={pushToast}
          />

          <section aria-labelledby="how-title" className="brut space-y-3 bg-yellow p-5">
            <h2 id="how-title" className="text-xl font-bold uppercase">How it works</h2>
            <ul className="list-disc space-y-2 pl-5 font-medium">
              <li>A reminder is a rule: a public entity on Arkiv that says when to fire and which action to run.</li>
              <li>Workers, run by anyone, watch the rules and fire them. The Telegram worker holds the bot token.</li>
              <li>Each firing writes a signed receipt entity, so you can check that it happened.</li>
              <li>Privacy comes from sealing: your chat code is encrypted to that one worker, so the public rule reveals nothing.</li>
            </ul>
          </section>
        </main>
      </div>

      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </>
  );
}
