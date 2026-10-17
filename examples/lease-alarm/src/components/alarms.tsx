"use client";

import { useEffect, useState } from "react";
import type { RuleWithStatus } from "arkiv-triggers";
import { APP, BLOCK_SECONDS, currentBlock, errorText, type Clock, type Session } from "@/lib/arkiv";

type Props = {
  session?: Session;
  labels: Record<string, string>;
  refreshKey: number;
};

const STATUS_STYLE: Record<RuleWithStatus["status"], string> = {
  active: "bg-cyan",
  fired: "bg-yellow",
  failed: "bg-pink",
};

function formatLeft(seconds: number): string {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

export function Alarms({ session, labels, refreshKey }: Props) {
  const [rules, setRules] = useState<RuleWithStatus[]>();
  const [clock, setClock] = useState<Clock>();
  const [now, setNow] = useState(0);
  const [error, setError] = useState<string>();
  const triggers = session?.triggers;
  const address = session?.address;

  // One clock read; countdowns are computed from it locally.
  useEffect(() => {
    if (!triggers) return;
    let alive = true;
    triggers
      .clock()
      .then((c) => alive && setClock({ ...c, fetchedAt: Date.now() }))
      .catch((e) => alive && setError(errorText(e)));
    return () => {
      alive = false;
    };
  }, [triggers]);

  // Load the wallet's rules, then keep them live: receipts and new rules trigger a reload.
  useEffect(() => {
    if (!triggers || !address) return;
    let alive = true;
    const load = () =>
      triggers
        .listRules({ creator: address, app: APP })
        .then((r) => {
          if (!alive) return;
          setRules(r);
          setError(undefined);
        })
        .catch((e) => alive && setError(errorText(e)));
    void load();
    const stop = triggers.watch({
      creator: address,
      onReceipt: () => void load(),
      onRule: () => void load(),
      onError: (e) => alive && setError(errorText(e)),
      minIntervalMs: 8000,
    });
    return () => {
      alive = false;
      stop();
    };
  }, [triggers, address, refreshKey]);

  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  if (!session) {
    return (
      <section className="brut p-5">
        <h2 className="text-2xl font-bold uppercase">03 My reminders</h2>
        <p className="mt-2 font-medium">Connect your wallet to see the reminders you made.</p>
      </section>
    );
  }

  return (
    <section className="brut p-5 space-y-4">
      <h2 className="text-2xl font-bold uppercase">03 My reminders</h2>
      {error && <p className="font-bold text-red-700">{error}</p>}
      {!rules && !error && <p className="font-medium">Loading...</p>}
      {rules?.length === 0 && <p className="font-medium">No reminders yet. Arm one above.</p>}

      <ul className="grid gap-5 md:grid-cols-2">
        {rules?.map((r) => {
          const receipt = r.receipts[0];
          let countdown = "";
          if (r.status === "active" && r.deadline !== undefined && clock) {
            const blocksLeft = Number(r.deadline - currentBlock(clock, now));
            countdown = blocksLeft <= 0 ? "Due now, waiting for a worker" : formatLeft(blocksLeft * BLOCK_SECONDS);
          }
          return (
            <li key={r.key} className="brut p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <h3 className="text-lg font-bold break-words">{labels[r.key] ?? "Reminder"}</h3>
                <span className={`pill ${STATUS_STYLE[r.status]}`}>{r.status}</span>
              </div>
              <p className="font-mono text-xs break-all">{r.key}</p>
              {r.status === "active" && (
                <p className="text-2xl font-bold">{countdown || "Deadline unknown"}</p>
              )}
              {receipt ? (
                <p className="border-t-3 border-black pt-2 text-sm font-medium">
                  Last receipt: <span className="font-bold">{receipt.status}</span>
                  {receipt.result.messageId !== undefined && <> · Telegram message #{receipt.result.messageId}</>}
                  {receipt.reason && <> · {receipt.reason}</>}
                </p>
              ) : (
                <p className="text-sm">No receipt yet.</p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
