"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { WorkerInfo } from "arkiv-triggers";
import {
  APP,
  BLOCK_SECONDS,
  EARLY,
  LIFETIMES,
  RULE_MESSAGE,
  createReminder,
  errorText,
  saveLabel,
  type ReminderPlan,
  type SavedTelegram,
  type Session,
} from "@/lib/arkiv";
import { PrivacyPanel } from "./privacy-panel";

type Props = {
  session?: Session;
  telegram?: SavedTelegram;
  sendWorker?: WorkerInfo;
  onCreated: () => void;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** The local value for <input type="datetime-local">, `minutes` from now. */
function localInput(minutes: number) {
  const d = new Date(Date.now() + minutes * 60_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ReminderForm({ session, telegram, sendWorker, onCreated }: Props) {
  const [label, setLabel] = useState("");
  const [mode, setMode] = useState<"timer" | "date">("timer");
  const [lifetimeId, setLifetimeId] = useState(LIFETIMES[0].id);
  const [earlyId, setEarlyId] = useState(EARLY[0].id);
  // Clock-based defaults are set after mount: reading Date.now() during render breaks prerendering.
  const [dateValue, setDateValue] = useState("");
  const [minDate, setMinDate] = useState("");
  useEffect(() => {
    setDateValue(localInput(10));
    setMinDate(localInput(1));
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();

  const lifetime = LIFETIMES.find((l) => l.id === lifetimeId) ?? LIFETIMES[0];
  // An early offset must be shorter than the timer, or the rule would fire at once.
  const earlyOptions = EARLY.filter((o) => o.blocks < lifetime.seconds / BLOCK_SECONDS);
  const early = earlyOptions.find((o) => o.id === earlyId) ?? earlyOptions[0];

  const ready = !!session && !!telegram && !!sendWorker;
  const blocker = !session
    ? "Connect your wallet first"
    : !sendWorker
      ? "No Telegram worker online"
      : !telegram
        ? "Link Telegram first"
        : busy
          ? "Creating..."
          : "Arm reminder";

  const plannedBlock = mode === "date" ? "from your date (set on create)" : `on: expire, target: <timer entity>, offset: ${early.blocks}`;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!session || !telegram || !sendWorker) return;
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    try {
      let plan: ReminderPlan;
      if (mode === "date") {
        const date = new Date(dateValue);
        if (Number.isNaN(date.getTime())) throw new Error("Pick a valid date and time.");
        plan = { mode, date };
      } else {
        plan = { mode, lifetimeSeconds: lifetime.seconds, earlyBlocks: early.blocks };
      }
      const res = await createReminder({ session, plan, chat: telegram.sealed, worker: sendWorker.worker });
      // The label is the only personal text, and it stays in this browser.
      saveLabel(res.key, label.trim() || "Reminder");
      setLabel("");
      setDone(`Armed as ${res.name}. Rule ${res.key.slice(0, 10)}...`);
      res.warnings.forEach((w) => console.info("[private-pager]", w));
      onCreated();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-5">
      <form onSubmit={submit} className="brut p-5 space-y-5">
        <h2 className="text-2xl font-bold uppercase">02 New reminder</h2>

        <div className="space-y-2">
          <label htmlFor="label" className="block font-bold">
            What is it? <span className="font-normal">(stays on this device)</span>
          </label>
          <input
            id="label"
            className="brut-input"
            value={label}
            maxLength={80}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Rent is due"
            disabled={!ready}
          />
        </div>

        <fieldset className="space-y-2">
          <legend className="font-bold">When</legend>
          <div className="flex flex-wrap gap-3">
            {(["timer", "date"] as const).map((m) => (
              <button
                key={m}
                type="button"
                disabled={!ready}
                onClick={() => setMode(m)}
                className={`brut-btn ${mode === m ? "bg-yellow" : "bg-white"}`}
              >
                {m === "timer" ? "When a timer ends" : "At a date and time"}
              </button>
            ))}
          </div>
        </fieldset>

        {mode === "timer" ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="lifetime" className="block font-bold">Timer length</label>
              <select
                id="lifetime"
                className="brut-input"
                value={lifetime.id}
                disabled={!ready}
                onChange={(e) => setLifetimeId(e.target.value)}
              >
                {LIFETIMES.map((l) => (
                  <option key={l.id} value={l.id}>{l.label}</option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <label htmlFor="early" className="block font-bold">Remind me early</label>
              <select
                id="early"
                className="brut-input"
                value={early.id}
                disabled={!ready}
                onChange={(e) => setEarlyId(e.target.value)}
              >
                {earlyOptions.map((o) => (
                  <option key={o.id} value={o.id}>{o.label}</option>
                ))}
              </select>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <label htmlFor="when" className="block font-bold">Date and time (your local time)</label>
            <input
              id="when"
              type="datetime-local"
              className="brut-input"
              value={dateValue}
              min={minDate}
              disabled={!ready}
              onChange={(e) => setDateValue(e.target.value)}
            />
          </div>
        )}

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <button type="submit" className="brut-btn bg-yellow" disabled={!ready || busy}>
            {blocker}
          </button>
          {error && <p className="font-bold text-red-700">{error}</p>}
          {done && <p className="font-bold">{done}</p>}
        </div>
      </form>

      <PrivacyPanel
        publicFields={[
          { label: "name", value: "Reminder xxxxxx (random)" },
          { label: "trigger", value: plannedBlock },
          { label: "action", value: "telegram" },
          { label: "message", value: RULE_MESSAGE },
          { label: "chat", value: telegram ? `${telegram.sealed.slice(0, 24)}...` : "(link Telegram first)" },
          { label: "worker", value: sendWorker?.worker ?? "(no worker online)" },
          { label: "retries", value: "3" },
          { label: "app", value: APP },
        ]}
        privateItems={[
          `Your chat code. Sealed in this browser to worker ${sendWorker ? sendWorker.worker.slice(0, 10) + "..." : "(none)"}, so no one else can open it. Here only the last 4 digits (${telegram ? "..." + telegram.last4 : "none"}) are shown.`,
          "What the reminder is about. The label you type is saved only in this browser, never in a rule.",
          "The Telegram bot token. It lives only on the worker, never in this app.",
          "Note: rules are public, so privacy comes from sealing, not hiding. Anyone can see that a reminder exists and when it fires.",
        ]}
      />
    </section>
  );
}
