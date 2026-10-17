"use client";

import { useState, type FormEvent } from "react";
import type { Hex } from "viem";
import Box from "./Box";
import { makeTriggers, EXPLORER, type Triggers } from "@/lib/arkiv";
import { RULE_KEY_RE, classifyError, explorerAddress, short } from "@/lib/format";
import { buildAudit, type AuditView } from "@/lib/audit";

export default function AuditPanel() {
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [view, setView] = useState<AuditView | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastKey, setLastKey] = useState<string | null>(null);

  const lookup = async (raw: string) => {
    setLastKey(raw);
    setLoading(true);
    setError(null);
    setNotFound(false);
    setView(null);
    try {
      const t: Triggers = makeTriggers();
      const key = raw.toLowerCase() as Hex;
      const [trail, clock] = await Promise.all([t.getRule(key), t.clock()]);
      if (!trail) setNotFound(true);
      else setView(buildAudit(trail, key, clock));
    } catch (e) {
      setError(classifyError(e));
    } finally {
      setLoading(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const value = input.trim();
    if (!RULE_KEY_RE.test(value)) {
      setInputError("Paste a rule key: 0x followed by 64 hex characters.");
      return;
    }
    setInputError(null);
    void lookup(value);
  };

  return (
    <Box label="AUDIT">
      <p className="muted-small">
        Paste a rule key to see what it does, whether it fired, and who did it.
      </p>
      <form onSubmit={onSubmit} className="form-row">
        <input
          className="crt-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="0x… rule key (64 hex characters)"
          aria-label="Rule key"
          spellCheck={false}
        />
        <button className="crt-btn" type="submit" disabled={loading}>
          {loading ? "READING…" : "AUDIT"}
        </button>
      </form>
      {inputError && <p className="bad">{inputError}</p>}

      {error && (
        <p className="warn">
          {error}{" "}
          {lastKey && (
            <button className="crt-btn" type="button" onClick={() => void lookup(lastKey)}>
              RETRY
            </button>
          )}
        </p>
      )}
      {notFound && <p className="dim">No rule exists at this key on Tiramisu.</p>}

      {view && (
        <div>
          <p className="sentence">{view.sentence}</p>
          {view.name && <p className="dim">name: {view.name}</p>}
          <div className="row">
            <span className={view.statusTone === "ok" ? "" : view.statusTone === "bad" ? "bad" : "warn"}>
              STATUS {view.status}
            </span>
            <span>deadline: {view.deadline}</span>
            <span>target expires: {view.targetExpiresAt}</span>
          </div>
          <div className="row">
            <span title={view.key}>rule {short(view.key, 10, 6)}</span>
            <span>
              creator{" "}
              <a href={explorerAddress(view.creator)} target="_blank" rel="noopener noreferrer">
                {short(view.creator, 8, 6)}
              </a>
            </span>
            <span>
              worker:{" "}
              {view.isAnyWorker ? (
                view.worker
              ) : (
                <a href={explorerAddress(view.worker)} target="_blank" rel="noopener noreferrer">
                  {short(view.worker, 8, 6)}
                </a>
              )}
            </span>
          </div>

          <h3 className="box-title" style={{ fontSize: 22, margin: "18px 0 6px" }}>
            [ LIVE CLAIMS ]
          </h3>
          {view.claims.length === 0 ? (
            <p className="dim">no live claims. A claim is a 60-second lease and drops out when it lapses.</p>
          ) : (
            view.claims.map((c) => (
              <div className="row" key={`${c.worker}-${c.until}`}>
                <a href={explorerAddress(c.worker)} target="_blank" rel="noopener noreferrer">
                  {short(c.worker, 8, 6)}
                </a>
                <span className="dim">lease until {c.until}</span>
              </div>
            ))
          )}

          <h3 className="box-title" style={{ fontSize: 22, margin: "18px 0 6px" }}>
            [ TIMELINE ]
          </h3>
          <ol className="timeline">
            {view.events.map((ev, i) => (
              <li key={`${ev.label}-${ev.block}-${i}`}>
                <span className="dim">{ev.time}</span>{" "}
                <span className={ev.tone === "ok" ? "" : ev.tone === "dim" ? "dim" : ev.tone}>
                  {ev.label.toUpperCase()}
                </span>{" "}
                {ev.worker && (
                  <a href={explorerAddress(ev.worker)} target="_blank" rel="noopener noreferrer">
                    {short(ev.worker, 8, 6)}
                  </a>
                )}{" "}
                <span className="dim">{ev.detail}</span>
              </li>
            ))}
          </ol>

          <section className="box" style={{ marginTop: 22 }}>
            <h3 className="box-title" style={{ fontSize: 22 }}>
              [ VERIFY ]
            </h3>
            <p>
              Everything on this screen was read from Arkiv by this page, in your browser. There is no backend.
              Each receipt&apos;s worker is the receipt entity&apos;s creator, as recorded by Arkiv itself, not a
              name the worker writes into its own payload. Check it yourself on the explorer:
            </p>
            <ul>
              <li>
                rule creator:{" "}
                <a href={explorerAddress(view.creator)} target="_blank" rel="noopener noreferrer">
                  {view.creator}
                </a>
              </li>
              {view.workers.map((w) => (
                <li key={w}>
                  fired or claimed by:{" "}
                  <a href={explorerAddress(w)} target="_blank" rel="noopener noreferrer">
                    {w}
                  </a>
                </li>
              ))}
              {view.workers.length === 0 && (
                <li className="dim">no worker has claimed or fired this rule yet.</li>
              )}
            </ul>
            <p className="muted-small">
              Explorer:{" "}
              <a href={EXPLORER} target="_blank" rel="noopener noreferrer">
                {EXPLORER.replace("https://", "")}
              </a>
            </p>
          </section>
        </div>
      )}
    </Box>
  );
}
