"use client";

import { useEffect, useState } from "react";
import type { WorkerInfo } from "arkiv-triggers";
import {
  clearTelegram,
  connectWallet,
  errorText,
  loadLabels,
  loadTelegram,
  readTriggers,
  saveTelegram,
  sendWorkerFor,
  telegramWorkers,
  type SavedTelegram,
  type Session,
} from "@/lib/arkiv";
import { Alarms } from "@/components/alarms";
import { ReminderForm } from "@/components/reminder-form";
import { TelegramSetup } from "@/components/telegram-setup";

export default function Home() {
  const [session, setSession] = useState<Session>();
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string>();
  const [workers, setWorkers] = useState<WorkerInfo[]>();
  const [workersError, setWorkersError] = useState<string>();
  const [telegram, setTelegram] = useState<SavedTelegram>();
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [refreshKey, setRefreshKey] = useState(0);

  // Browser storage and the chain are read after mount, so the server render stays identical.
  useEffect(() => {
    setTelegram(loadTelegram());
    setLabels(loadLabels());
    readTriggers()
      .listWorkers()
      .then(setWorkers)
      .catch((e) => setWorkersError(errorText(e)));
  }, []);

  const sendWorker = sendWorkerFor(workers, telegram);
  // Linking seals to any online Telegram worker; sending needs the one the code was sealed to.
  const anyTelegramWorker = workers ? telegramWorkers(workers)[0] : undefined;

  async function connect() {
    setConnecting(true);
    setConnectError(undefined);
    try {
      setSession(await connectWallet());
    } catch (e) {
      setConnectError(errorText(e));
    } finally {
      setConnecting(false);
    }
  }

  function linkTelegram(s: SavedTelegram) {
    saveTelegram(s);
    setTelegram(s);
  }

  function unlinkTelegram() {
    clearTelegram();
    setTelegram(undefined);
  }

  return (
    <div className="mx-auto max-w-5xl space-y-10 px-4 py-8 sm:px-6">
      <header className="brut p-5 flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-2">
          <p className="pill bg-pink">Private pillar</p>
          <h1 className="text-4xl font-bold uppercase leading-none sm:text-5xl">Private Pager</h1>
          <p className="max-w-xl font-medium">
            Personal reminders, delivered to your Telegram. The rules are public on Arkiv, but nothing personal is in them.
          </p>
        </div>
        <div className="space-y-2 sm:text-right">
          {session ? (
            <span className="brut-btn inline-block bg-cyan">
              {session.address.slice(0, 6)}...{session.address.slice(-4)}
            </span>
          ) : (
            <button className="brut-btn bg-yellow" onClick={connect} disabled={connecting}>
              {connecting ? "Connecting..." : "Connect wallet"}
            </button>
          )}
          {connectError && <p className="max-w-xs font-bold text-red-700">{connectError}</p>}
        </div>
      </header>

      {workersError && (
        <p className="brut p-4 font-bold bg-pink">Could not reach Arkiv to look for workers: {workersError}</p>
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
        telegram={telegram}
        sendWorker={sendWorker}
        onCreated={() => {
          setLabels(loadLabels());
          setRefreshKey((k) => k + 1);
        }}
      />

      <Alarms session={session} labels={labels} refreshKey={refreshKey} />

      <footer className="brut p-5 space-y-3 bg-yellow">
        <h2 className="text-xl font-bold uppercase">How it works</h2>
        <ul className="list-disc space-y-2 pl-5 font-medium">
          <li>A reminder is a rule: a public entity on Arkiv that says when to fire and which action to run.</li>
          <li>Workers, run by anyone, watch the rules and fire them. The Telegram worker holds the bot token.</li>
          <li>Each firing writes a signed receipt entity, so you can check that it happened.</li>
          <li>Privacy comes from sealing: your chat code is encrypted to that one worker, so the public rule reveals nothing.</li>
        </ul>
      </footer>
    </div>
  );
}
