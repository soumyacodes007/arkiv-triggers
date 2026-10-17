"use client";

import { useId, useState, useSyncExternalStore, type FormEvent } from "react";
import type { WorkerInfo } from "arkiv-triggers";
import {
  APP,
  BLOCK_SECONDS,
  EARLY,
  FAUCET_URL,
  LIFETIMES,
  RULE_MESSAGE,
  createReminder,
  saveLabel,
  type ReminderPlan,
  type SavedTelegram,
  type Session,
} from "@/lib/arkiv";
import { friendlyError } from "@/lib/errors";
import { PrivacyPanel } from "./privacy-panel";
import type { ToastInput } from "./toasts";

type Props = {
  session?: Session;
  balance?: bigint;
  telegram?: SavedTelegram;
  sendWorker?: WorkerInfo;
  onCreated: () => void;
  onNotice: (n: ToastInput) => void;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** The local value for <input type="datetime-local">, `minutes` from now. */
function localInput(minutes: number) {
  const d = new Date(Date.now() + minutes * 60_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const fieldLabel = "block font-bold";
const subscribeNothing = () => () => undefined;

export function ReminderForm({ session, balance, telegram, sendWorker, onCreated, onNotice }: Props) {
  const [label, setLabel] = useState("");
  const [mode, setMode] = useState<"timer" | "date">("timer");
  const [lifetimeId, setLifetimeId] = useState(LIFETIMES[0].id);
  const [earlyId, setEarlyId] = useState(EARLY[0].id);
  // Clock-based defaults only exist on the client, so they wait for mount (Date.now() breaks prerendering).
  const mounted = useSyncExternalStore(subscribeNothing, () => true, () => false);
  const [dateChoice, setDateValue] = useState<string>();
  const dateValue = dateChoice ?? (mounted ? localInput(10) : "");
  const minDate = mounted ? localInput(1) : "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const hintId = useId();
  const labelId = useId();

  const lifetime = LIFETIMES.find((l) => l.id === lifetimeId) ?? LIFETIMES[0];
  // An early offset must be shorter than the timer, or the rule would fire at once.
  const earlyOptions = EARLY.filter((o) => o.blocks < lifetime.seconds / BLOCK_SECONDS);
  const early = earlyOptions.find((o) => o.id === earlyId) ?? earlyOptions[0];

  // The first unmet requirement is the reason the button is disabled.
  const blocker = !session
    ? "Connect a wallet in step 00 first."
    : balance === BigInt(0)
      ? "This wallet has no GLM yet. Get test GLM in step 00."
      : !telegram
        ? "Link Telegram in step 01 first."
        : !sendWorker
          ? "No Telegram worker is online, so reminders cannot be sent right now."
          : mode === "date" && !dateValue
            ? "Pick a date and time."
            : undefined;
  const canSubmit = !blocker && !busy;

  const plannedTrigger =
    mode === "date" ? "on: block, fireat: set from your date" : `on: expire, offset: ${early.blocks} blocks`;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!session || !telegram || !sendWorker || !canSubmit) return;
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
      setDone(`Armed. It will message your Telegram when it is due. Track it in step 03.`);
      onNotice({ tone: "ok", title: "Reminder armed", body: label.trim() || res.name });
      onCreated();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="new-title" className="space-y-5">
      <form onSubmit={submit} className="brut space-y-6 p-5" aria-describedby={hintId}>
        <h2 id="new-title" className="text-2xl font-bold uppercase">
          02 New reminder
        </h2>

        <div className="space-y-2">
          <label htmlFor={labelId} className={fieldLabel}>
            What is it? <span className="font-normal">(stays on this device)</span>
          </label>
          <input
            id={labelId}
            className="brut-input"
            value={label}
            maxLength={80}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Rent is due"
            disabled={!session}
          />
        </div>

        <div role="group" aria-labelledby="when-legend" className="space-y-2">
          <p id="when-legend" className={fieldLabel}>When</p>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              aria-pressed={mode === "timer"}
              disabled={!session}
              onClick={() => setMode("timer")}
              className={`brut-btn ${mode === "timer" ? "bg-yellow" : "bg-white"}`}
            >
              When a timer ends
            </button>
            <button
              type="button"
              aria-pressed={mode === "date"}
              disabled={!session}
              onClick={() => setMode("date")}
              className={`brut-btn ${mode === "date" ? "bg-yellow" : "bg-white"}`}
            >
              At a date and time
            </button>
          </div>
        </div>

        {mode === "timer" ? (
          <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="lifetime" className={fieldLabel}>Timer length</label>
              <select
                id="lifetime"
                className="brut-input"
                value={lifetime.id}
                disabled={!session}
                onChange={(e) => setLifetimeId(e.target.value)}
              >
                {LIFETIMES.map((l) => (
                  <option key={l.id} value={l.id}>{l.label}</option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <label htmlFor="early" className={fieldLabel}>Remind me early</label>
              <select
                id="early"
                className="brut-input"
                value={early.id}
                disabled={!session}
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
            <label htmlFor="when" className={fieldLabel}>Date and time (your local time)</label>
            <input
              id="when"
              type="datetime-local"
              className="brut-input"
              value={dateValue}
              min={minDate}
              disabled={!session}
              onChange={(e) => setDateValue(e.target.value)}
            />
          </div>
        )}

        <div className="space-y-3">
          <button type="submit" className="brut-btn w-full bg-yellow sm:w-auto" disabled={!canSubmit} aria-describedby={hintId}>
            {busy ? "Creating..." : "Arm reminder"}
          </button>
          <p id={hintId} aria-live="polite" className="text-sm font-medium">
            {blocker ?? "Ready. Two wallet confirmations for a timer, one for a date."}
            {blocker && balance === BigInt(0) && (
              <>
                {" "}
                <a href={FAUCET_URL} target="_blank" rel="noreferrer" className="font-bold underline">
                  Open the faucet
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              </>
            )}
          </p>
          {error && (
            <p role="alert" className="font-bold text-red-700">
              {error}
            </p>
          )}
          {done && <p role="status" className="font-bold">{done}</p>}
        </div>
      </form>

      <PrivacyPanel
        publicFields={[
          { label: "name", value: "Reminder xxxxxx (random)" },
          { label: "trigger", value: plannedTrigger },
          { label: "action", value: "telegram" },
          { label: "message", value: RULE_MESSAGE },
          { label: "chat", value: telegram ? `${telegram.sealed.slice(0, 24)}...` : "(link Telegram first)" },
          { label: "worker", value: sendWorker?.worker ?? "(no worker online)" },
          { label: "retries", value: "3" },
          { label: "app", value: APP },
        ]}
        privateItems={[
          `Your chat code. Sealed in this browser to worker ${sendWorker ? sendWorker.worker.slice(0, 10) + "..." : "(none)"}, so no one else can open it. Only the last 4 digits (${telegram ? "..." + telegram.last4 : "none"}) are shown here.`,
          "What the reminder is about. The label you type is saved only in this browser, never in a rule.",
          "The Telegram bot token. It lives only on the worker, never in this app.",
          "Rules are public, so privacy comes from sealing, not hiding. Anyone can see that a reminder exists and when it fires.",
        ]}
      />
    </section>
  );
}
