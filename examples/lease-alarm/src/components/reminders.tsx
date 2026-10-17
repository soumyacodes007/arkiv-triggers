"use client";

import { useEffect, useRef, useState } from "react";
import type { AuditTrail, Receipt, RuleWithStatus } from "arkiv-triggers";
import type { Hex } from "viem";
import { APP, BLOCK_SECONDS, blockDate, currentBlock, type Clock, type Session } from "@/lib/arkiv";
import { friendlyError } from "@/lib/errors";
import { AuditView } from "./audit-view";
import type { ToastInput } from "./toasts";

type Status = RuleWithStatus["status"];
type Filter = "all" | "upcoming" | "sent" | "failed";
type LiveState = "connecting" | "live" | "reconnecting";
type AuditState =
  | { state: "loading" }
  | { state: "ready"; trail?: AuditTrail }
  | { state: "error"; message: string };

const FILTERS: { id: Filter; label: string; match: (s: Status) => boolean }[] = [
  { id: "upcoming", label: "Upcoming", match: (s) => s === "active" },
  { id: "sent", label: "Sent", match: (s) => s === "fired" },
  { id: "failed", label: "Failed", match: (s) => s === "failed" },
  { id: "all", label: "All", match: () => true },
];

const STATUS_STYLE: Record<Status, string> = {
  active: "bg-cyan",
  fired: "bg-yellow",
  failed: "bg-pink",
};

const LIVE_STYLE: Record<LiveState, { text: string; style: string }> = {
  connecting: { text: "Connecting", style: "bg-white" },
  live: { text: "Live", style: "bg-cyan" },
  reconnecting: { text: "Reconnecting", style: "bg-yellow" },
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

function Skeleton() {
  return (
    <ul className="grid gap-5 md:grid-cols-2" aria-hidden="true">
      {[0, 1].map((i) => (
        <li key={i} className="brut animate-pulse space-y-3 p-4">
          <div className="h-6 w-2/3 border-3 border-black bg-white" />
          <div className="h-4 w-full border-3 border-black bg-white" />
          <div className="h-8 w-1/2 border-3 border-black bg-white" />
        </li>
      ))}
    </ul>
  );
}

type CardProps = {
  rule: RuleWithStatus;
  label: string;
  clock?: Clock;
  now: number;
  expanded: boolean;
  audit?: AuditState;
  confirming: boolean;
  deleting: boolean;
  onToggle: () => void;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
};

function RuleCard({
  rule,
  label,
  clock,
  now,
  expanded,
  audit,
  confirming,
  deleting,
  onToggle,
  onAskDelete,
  onCancelDelete,
  onConfirmDelete,
}: CardProps) {
  const receipt = rule.receipts[0] as Receipt | undefined;
  const detailId = `detail-${rule.key}`;

  let timing = "";
  if (rule.status === "active" && rule.deadline !== undefined && clock) {
    const blocksLeft = Number(rule.deadline - currentBlock(clock, now));
    timing = blocksLeft <= 0 ? "Due now, waiting for a worker" : formatLeft(blocksLeft * BLOCK_SECONDS);
  } else if (rule.status === "fired" && receipt) {
    timing = `Sent ${clock ? blockDate(clock, receipt.firedAt).toLocaleString() : `at block ${receipt.firedAt}`}`;
  }

  return (
    <li className="brut flex min-w-0 flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 break-words text-lg font-bold">{label}</h3>
        <span className={`pill shrink-0 ${STATUS_STYLE[rule.status]}`}>{rule.status}</span>
      </div>

      {rule.status === "active" ? (
        <p className="text-2xl font-bold">{timing || "Deadline unknown"}</p>
      ) : (
        <p className="font-medium">{timing || (rule.status === "failed" ? "Did not reach Telegram" : "")}</p>
      )}

      {receipt?.result.messageId !== undefined && <p className="text-sm">Telegram message #{receipt.result.messageId}</p>}
      {rule.status === "failed" && receipt?.reason && <p className="text-sm">Reason: {receipt.reason}</p>}

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          className="brut-btn bg-white"
          aria-expanded={expanded}
          aria-controls={detailId}
          onClick={onToggle}
        >
          {expanded ? "Hide details" : "Details"}
        </button>
        {!confirming && (
          <button type="button" className="brut-btn bg-white" onClick={onAskDelete} disabled={deleting}>
            Delete
          </button>
        )}
      </div>

      {confirming && (
        <div
          role="alertdialog"
          aria-labelledby={`confirm-${rule.key}`}
          className="flex flex-col gap-3 border-3 border-black bg-pink/40 p-3"
          onKeyDown={(e) => {
            if (e.key === "Escape") onCancelDelete();
          }}
        >
          <p id={`confirm-${rule.key}`} className="font-bold">
            Delete this reminder? The worker will not fire it.
          </p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className="brut-btn bg-pink" onClick={onConfirmDelete} disabled={deleting} autoFocus>
              {deleting ? "Deleting..." : "Yes, delete"}
            </button>
            <button type="button" className="brut-btn bg-white" onClick={onCancelDelete} disabled={deleting}>
              Keep it
            </button>
          </div>
        </div>
      )}

      {expanded && (
        <div id={detailId} className="border-t-3 border-black pt-4">
          {!audit || audit.state === "loading" ? (
            <p className="animate-pulse font-medium">Reading the audit trail from Arkiv...</p>
          ) : audit.state === "error" ? (
            <p className="font-bold text-red-700">{audit.message}</p>
          ) : audit.trail ? (
            <AuditView trail={audit.trail} clock={clock} />
          ) : (
            <p className="font-medium">This rule could not be read back from Arkiv yet.</p>
          )}
        </div>
      )}
    </li>
  );
}

export function Reminders({
  session,
  labels,
  refreshKey,
  onFired,
  onNotice,
}: {
  session?: Session;
  labels: Record<string, string>;
  refreshKey: number;
  onFired: (r: Receipt) => void;
  onNotice: (n: ToastInput) => void;
}) {
  const [rules, setRules] = useState<RuleWithStatus[]>();
  const [clock, setClock] = useState<Clock>();
  const [now, setNow] = useState(0);
  const [error, setError] = useState<string>();
  const [live, setLive] = useState<LiveState>("connecting");
  const [retry, setRetry] = useState(0);
  const [filter, setFilter] = useState<Filter>("upcoming");
  const [expanded, setExpanded] = useState<string>();
  const [audits, setAudits] = useState<Record<string, AuditState>>({});
  const [confirmKey, setConfirmKey] = useState<string>();
  const [deletingKey, setDeletingKey] = useState<string>();

  const triggers = session?.triggers;
  const address = session?.address;

  // Callbacks can change every render; keep the latest without restarting the watch.
  const onFiredRef = useRef(onFired);
  const onNoticeRef = useRef(onNotice);
  useEffect(() => {
    onFiredRef.current = onFired;
    onNoticeRef.current = onNotice;
  }, [onFired, onNotice]);

  // One clock read; countdowns are computed locally from it.
  useEffect(() => {
    if (!triggers) return;
    let alive = true;
    triggers
      .clock()
      .then((c) => {
        if (!alive) return;
        const t = Date.now();
        setClock({ ...c, fetchedAt: t });
        setNow(t);
      })
      .catch((e) => {
        if (alive) setError(friendlyError(e));
      });
    return () => {
      alive = false;
    };
  }, [triggers]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Load the wallet's rules and keep them live. A receipt or a new rule reloads the list.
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
        .catch((e) => {
          if (alive) setError(friendlyError(e));
        });
    void load();
    const stop = triggers.watch({
      creator: address,
      onReceipt: (r) => {
        void load();
        onFiredRef.current(r);
      },
      onRule: () => void load(),
      onStatus: (s) => {
        if (alive) setLive(s === "live" ? "live" : "reconnecting");
      },
      minIntervalMs: 8000,
    });
    return () => {
      alive = false;
      stop();
    };
  }, [triggers, address, refreshKey, retry]);

  async function loadAudit(key: Hex) {
    if (!triggers) return;
    setAudits((a) => ({ ...a, [key]: { state: "loading" } }));
    try {
      const trail = await triggers.getRule(key);
      setAudits((a) => ({ ...a, [key]: { state: "ready", trail } }));
    } catch (e) {
      setAudits((a) => ({ ...a, [key]: { state: "error", message: friendlyError(e) } }));
    }
  }

  function toggle(key: Hex) {
    if (expanded === key) {
      setExpanded(undefined);
      return;
    }
    setExpanded(key);
    if (!audits[key] || audits[key].state === "error") void loadAudit(key);
  }

  async function remove(key: Hex) {
    if (!triggers) return;
    setDeletingKey(key);
    try {
      await triggers.deleteRule(key);
      setRules((prev) => prev?.filter((r) => r.key !== key));
      setExpanded((e) => (e === key ? undefined : e));
      onNoticeRef.current({ tone: "info", title: "Reminder deleted", body: "The worker will not fire it." });
    } catch (e) {
      onNoticeRef.current({ tone: "warn", title: "Could not delete", body: friendlyError(e) });
    } finally {
      setDeletingKey(undefined);
      setConfirmKey(undefined);
    }
  }

  if (!session) {
    return (
      <section aria-labelledby="reminders-title" className="brut space-y-3 p-5">
        <h2 id="reminders-title" className="text-2xl font-bold uppercase">03 My reminders</h2>
        <p className="font-medium">Connect a wallet in step 00 to see the reminders you made.</p>
      </section>
    );
  }

  const activeFilter = FILTERS.find((f) => f.id === filter) ?? FILTERS[0];
  const shown = rules?.filter((r) => activeFilter.match(r.status)) ?? [];
  const count = (f: (typeof FILTERS)[number]) => rules?.filter((r) => f.match(r.status)).length ?? 0;
  const liveInfo = LIVE_STYLE[live];

  return (
    <section aria-labelledby="reminders-title" className="space-y-5">
      <div className="brut flex flex-wrap items-center justify-between gap-3 p-5">
        <h2 id="reminders-title" className="text-2xl font-bold uppercase">03 My reminders</h2>
        <span className={`pill ${liveInfo.style}`} role="status" aria-live="polite">
          <span aria-hidden="true">{live === "live" ? "● " : "○ "}</span>
          {liveInfo.text}
        </span>
      </div>

      <div role="group" aria-label="Filter reminders" className="flex flex-wrap gap-3">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            aria-pressed={filter === f.id}
            onClick={() => setFilter(f.id)}
            className={`brut-btn ${filter === f.id ? "bg-yellow" : "bg-white"}`}
          >
            {f.label}
            {rules ? ` (${count(f)})` : ""}
          </button>
        ))}
      </div>

      {error && !rules && (
        <div className="brut space-y-3 bg-pink/40 p-4">
          <p className="font-bold">{error}</p>
          <button type="button" className="brut-btn bg-white" onClick={() => setRetry((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}

      {!rules && !error && <Skeleton />}

      {rules && rules.length === 0 && (
        <div className="brut space-y-2 p-5">
          <p className="text-lg font-bold">No reminders yet.</p>
          <p className="font-medium">Arm your first one in step 02. It fires in your Telegram at the time you pick.</p>
        </div>
      )}

      {rules && rules.length > 0 && shown.length === 0 && (
        <div className="brut p-5">
          <p className="font-bold">Nothing in this filter.</p>
          <p className="font-medium">Choose All to see every reminder.</p>
        </div>
      )}

      {shown.length > 0 && (
        <ul className="grid gap-5 md:grid-cols-2">
          {shown.map((r) => (
            <RuleCard
              key={r.key}
              rule={r}
              label={labels[r.key] ?? "Reminder"}
              clock={clock}
              now={now}
              expanded={expanded === r.key}
              audit={audits[r.key]}
              confirming={confirmKey === r.key}
              deleting={deletingKey === r.key}
              onToggle={() => toggle(r.key)}
              onAskDelete={() => setConfirmKey(r.key)}
              onCancelDelete={() => setConfirmKey(undefined)}
              onConfirmDelete={() => void remove(r.key)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
