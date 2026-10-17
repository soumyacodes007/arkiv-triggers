"use client";

import { useId, useState, type FormEvent } from "react";
import type { WorkerInfo } from "arkiv-triggers";
import { BOT_URL, sealChat, type SavedTelegram } from "@/lib/arkiv";
import { friendlyError } from "@/lib/errors";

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
  const inputId = useId();
  const hintId = useId();
  const loading = workers === undefined;
  const stale = !!saved && !!worker && worker.worker.toLowerCase() !== saved.worker.toLowerCase();

  function seal(e: FormEvent) {
    e.preventDefault();
    setError(undefined);
    if (!code.trim()) {
      setError("Paste the chat code the bot sent you.");
      return;
    }
    if (!worker) {
      setError("No Telegram worker is online, so there is nothing to seal the code to.");
      return;
    }
    try {
      onSaved(sealChat(code, worker));
      setCode(""); // the plain code leaves React state as soon as it is sealed
    } catch (err) {
      setError(friendlyError(err));
    }
  }

  return (
    <section aria-labelledby="telegram-title" className="brut space-y-5 p-5">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="telegram-title" className="text-2xl font-bold uppercase">01 Telegram</h2>
        {loading ? (
          <span className="pill bg-white" role="status">Checking workers...</span>
        ) : worker ? (
          <span className="pill bg-cyan" role="status">Worker online</span>
        ) : (
          <span className="pill bg-pink" role="status">No Telegram worker online</span>
        )}
      </div>

      {!loading && !worker && (
        <p className="border-3 border-black bg-pink/40 p-3 font-medium">
          No Telegram worker is online right now, so reminders cannot be sent. You can still set everything up and
          try again later.
        </p>
      )}

      {saved ? (
        <div className="space-y-3">
          <p className="font-medium">
            Linked. Chat code ending <span className="font-bold">...{saved.last4}</span>, sealed to worker{" "}
            <span className="font-mono text-sm">{saved.worker.slice(0, 10)}...</span>
          </p>
          {stale && (
            <p className="border-3 border-black bg-yellow p-3 font-medium">
              The worker that sealed your code is offline or was replaced. Unlink and link again so a live worker can open it.
            </p>
          )}
          <button type="button" className="brut-btn bg-white" onClick={onUnlink}>
            Unlink Telegram
          </button>
        </div>
      ) : (
        <ol className="space-y-5">
          <li className="space-y-2">
            <p className="font-medium">1. Open the bot, tap Start, and it replies with your chat code.</p>
            <a
              className="brut-btn inline-block bg-cyan no-underline text-black"
              href={BOT_URL}
              target="_blank"
              rel="noreferrer"
            >
              Open @arku678_bot
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </li>
          <li>
            <form onSubmit={seal} className="space-y-2">
              <label htmlFor={inputId} className="block font-medium">
                2. Paste the code here. It is sealed in your browser before anything else happens.
              </label>
              <div className="flex flex-col gap-3 sm:flex-row">
                <input
                  id={inputId}
                  aria-describedby={hintId}
                  className="brut-input font-mono"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={code}
                  disabled={!worker}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="chat code"
                />
                <button type="submit" className="brut-btn whitespace-nowrap bg-pink" disabled={!worker}>
                  Seal and save
                </button>
              </div>
              <p id={hintId} className="text-sm">
                {worker ? "Press Enter to save." : "Waiting for a Telegram worker to come online."}
              </p>
              {error && (
                <p role="alert" className="font-bold text-red-700">
                  {error}
                </p>
              )}
            </form>
          </li>
        </ol>
      )}
    </section>
  );
}
