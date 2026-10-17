"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Receipt } from "arkiv-triggers";
import type { Hex } from "viem";
import Box from "./Box";
import { makeTriggers, EXPLORER, type Triggers } from "@/lib/arkiv";
import {
  ADDRESS_RE,
  classifyError,
  resultText,
  short,
  timeOf,
  toneFor,
  type Clock,
  type Tone,
} from "@/lib/format";

// Plain strings only: bigints stay out of React state and keys.
type ReceiptLine = {
  key: string;
  block: string;
  time: string;
  status: string;
  tone: Tone;
  action: string;
  rule: string;
  worker: string;
  result: string;
};

const MAX_LINES = 100;

function toLine(r: Receipt, clock?: Clock): ReceiptLine {
  return {
    key: r.key,
    block: r.firedAt.toString(),
    time: timeOf(r.firedAt, clock),
    status: r.status.toUpperCase(),
    tone: toneFor(r.status),
    action: r.action,
    rule: r.rule,
    worker: r.worker,
    result: resultText(r.result),
  };
}

function mergeLines(prev: ReceiptLine[], incoming: ReceiptLine[]): ReceiptLine[] {
  const byKey = new Map(prev.map((l) => [l.key, l] as const));
  for (const l of incoming) byKey.set(l.key, l);
  return [...byKey.values()]
    .sort((a, b) => (BigInt(a.block) > BigInt(b.block) ? -1 : BigInt(a.block) < BigInt(b.block) ? 1 : 0))
    .slice(0, MAX_LINES);
}

export default function LiveFeed() {
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [creator, setCreator] = useState<Hex | null>(null);
  const [lines, setLines] = useState<ReceiptLine[]>([]);
  const [wsStatus, setWsStatus] = useState<"live" | "reconnecting">("reconnecting");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const clockRef = useRef<Clock | undefined>(undefined);

  useEffect(() => {
    if (!creator) return;
    let alive = true;
    const t: Triggers = makeTriggers();
    const seen = new Set<string>();

    const addLines = (incoming: ReceiptLine[]) => {
      const fresh = incoming.filter((l) => !seen.has(l.key));
      fresh.forEach((l) => seen.add(l.key));
      if (fresh.length) setLines((prev) => mergeLines(prev, fresh));
    };

    const refreshClock = async () => {
      try {
        clockRef.current = await t.clock();
      } catch {
        // Keep the last clock; times fall back to block numbers if none is known.
      }
    };

    // Snapshot first: receipts already written for this creator's rules.
    (async () => {
      try {
        const [clock, list] = await Promise.all([t.clock(), t.listReceipts({ creator })]);
        if (!alive) return;
        clockRef.current = clock;
        addLines(list.map((r) => toLine(r, clock)));
      } catch (e) {
        if (alive) setError(classifyError(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();

    // Then live updates over one WebSocket.
    const stop = t.watch({
      creator,
      minIntervalMs: 8000,
      onReceipt: (r) => {
        if (alive) addLines([toLine(r, clockRef.current)]);
      },
      onStatus: (s) => {
        if (alive) setWsStatus(s);
      },
      onError: (e) => {
        if (alive) setError(classifyError(e));
      },
    });

    const clockTimer = setInterval(refreshClock, 30_000);

    return () => {
      alive = false;
      clearInterval(clockTimer);
      stop();
    };
  }, [creator]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const value = input.trim();
    if (!ADDRESS_RE.test(value)) {
      setInputError("Paste a wallet address: 0x followed by 40 hex characters.");
      return;
    }
    setInputError(null);
    startFollowing(value.toLowerCase() as Hex);
  };

  // Resets the feed for a new creator. Done here, not in the effect, so the effect only subscribes.
  const startFollowing = (next: Hex) => {
    setLines([]);
    setError(null);
    setLoading(true);
    setWsStatus("reconnecting");
    setCreator(next);
  };

  const stopFollowing = () => {
    setCreator(null);
    setInput("");
    setLines([]);
    setError(null);
    setLoading(false);
  };

  return (
    <Box label="LIVE FEED">
      <p className="muted-small">
        Receipts written by workers for one creator&apos;s rules. Paste a rule creator&apos;s wallet to follow it.
      </p>
      <form onSubmit={onSubmit} className="form-row">
        <input
          className="crt-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="0x… rule creator address"
          aria-label="Rule creator address"
          spellCheck={false}
        />
        <button className="crt-btn" type="submit">
          FOLLOW
        </button>
        {creator && (
          <button
            className="crt-btn"
            type="button"
            onClick={stopFollowing}
          >
            STOP
          </button>
        )}
      </form>
      {inputError && <p className="bad">{inputError}</p>}

      {creator && (
        <>
          <p className="muted-small">
            following{" "}
            <a href={`${EXPLORER}/address/${creator}`} target="_blank" rel="noopener noreferrer">
              {short(creator, 8, 6)}
            </a>{" "}
            · socket{" "}
            <span className={wsStatus === "live" ? "" : "warn"}>{wsStatus}</span>
            {loading ? " · reading snapshot…" : ` · ${lines.length} receipt(s)`}
          </p>
          {error && <p className="warn">{error}</p>}
          {!loading && lines.length === 0 && !error && (
            <p className="dim">no receipts yet for this creator. They appear here as workers fire rules.</p>
          )}
          <div role="log" aria-live="polite">
            {lines.map((l) => (
              <div className="row" key={l.key}>
                <span className="dim">{l.time}</span>
                <span className={l.tone === "ok" ? "" : l.tone === "warn" ? "warn" : "bad"}>{l.status}</span>
                <span>{l.action}</span>
                <span>rule {short(l.rule)}</span>
                <span>{l.result}</span>
                <span className="dim">
                  worker{" "}
                  <a href={`${EXPLORER}/address/${l.worker}`} target="_blank" rel="noopener noreferrer">
                    {short(l.worker)}
                  </a>
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </Box>
  );
}
