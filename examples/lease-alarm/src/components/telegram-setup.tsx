"use client";

import { useState } from "react";
import type { WorkerInfo } from "arkiv-triggers";
import { BOT_URL, sealChat, type SavedTelegram } from "@/lib/arkiv";

type Props = {
  workers?: WorkerInfo[];
  /** An online Telegram worker to seal the chat code to, if one is online. */
  worker?: WorkerInfo;
  saved?: SavedTelegram;
  onSaved: (s: SavedTelegram) => void;
  onUnlink: () => void;
};

export function TelegramSetup({ workers, worker, saved, onSaved, onUnlink }: Props) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const sealWorker = worker;
  const loading = workers === undefined;

  function seal() {
    setError(undefined);
    if (!code.trim()) return setError("Paste the chat code the bot sent you.");
    if (!sealWorker) return setError("No Telegram worker is online, so there is nothing to seal to.");
    onSaved(sealChat(code, sealWorker));
    setCode(""); // the plain code leaves React state as soon as it is sealed
  }

  const stale = saved && sealWorker && sealWorker.worker.toLowerCase() !== saved.worker.toLowerCase();

  return (
    <section className="brut p-5 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-2xl font-bold uppercase">01 Telegram</h2>
        {loading ? (
          <span className="pill bg-white">Checking workers...</span>
        ) : sealWorker ? (
          <span className="pill bg-cyan">Worker online</span>
        ) : (
          <span className="pill bg-pink">No Telegram worker online</span>
        )}
      </div>

      {!loading && !sealWorker && (
        <p className="border-3 border-black bg-pink/40 p-3 font-medium">
          No Telegram worker is online right now, so Private Pager cannot send reminders. Try again later.
        </p>
      )}

      {saved ? (
        <div className="space-y-3">
          <p className="font-medium">
            Linked. Chat code ending <span className="font-bold">...{saved.last4}</span>, sealed to worker{" "}
            <span className="font-mono text-sm">{saved.worker.slice(0, 10)}...</span>
          </p>
          {stale && (
            <p className="bg-yellow p-3 font-medium border-3 border-black">
              The worker that sealed your code is offline or replaced. Re-link so a live worker can open it.
            </p>
          )}
          <button className="brut-btn bg-white" onClick={onUnlink}>
            Unlink Telegram
          </button>
        </div>
      ) : (
        <ol className="space-y-4">
          <li className="space-y-2">
            <p className="font-medium">
              1. Open the bot, tap <span className="font-bold">Start</span>, and it replies with your chat code.
            </p>
            <a className="brut-btn inline-block bg-cyan no-underline text-black" href={BOT_URL} target="_blank" rel="noreferrer">
              Open @arku678_bot
            </a>
          </li>
          <li className="space-y-2">
            <label htmlFor="chat-code" className="block font-medium">
              2. Paste the code here. It is sealed in your browser before anything else happens.
            </label>
            <div className="flex flex-col gap-3 sm:flex-row">
              <input
                id="chat-code"
                className="brut-input font-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={code}
                disabled={!sealWorker}
                onChange={(e) => setCode(e.target.value)}
                placeholder="chat code"
              />
              <button className="brut-btn bg-pink whitespace-nowrap" onClick={seal} disabled={!sealWorker}>
                Seal and save
              </button>
            </div>
            {error && <p className="font-bold text-red-700">{error}</p>}
          </li>
        </ol>
      )}
    </section>
  );
}
