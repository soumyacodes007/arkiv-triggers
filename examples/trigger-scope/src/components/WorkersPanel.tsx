"use client";

import { useEffect, useState } from "react";
import Box from "./Box";
import { makeTriggers, EXPLORER, type Triggers } from "@/lib/arkiv";
import { classifyError, short } from "@/lib/format";

// WorkerInfo is not in the SDK export list, so derive it from the client.
type WorkerInfo = Awaited<ReturnType<Triggers["listWorkers"]>>[number];

export type WorkerView = {
  worker: string;
  online: boolean;
  mode: string;
  lastBlock: string;
  actions: string[];
  version: string;
  operatorVerified: boolean;
};

function toView(w: WorkerInfo): WorkerView {
  return {
    worker: w.worker,
    online: w.online,
    mode: w.mode,
    lastBlock: w.lastBlock.toString(),
    actions: [...w.actions],
    version: w.version,
    operatorVerified: w.operatorVerified,
  };
}

/** Online workers first, then by address, so the order is stable between refreshes. */
function sortViews(list: WorkerView[]): WorkerView[] {
  return [...list].sort((a, b) =>
    a.online === b.online ? a.worker.localeCompare(b.worker) : a.online ? -1 : 1,
  );
}

export default function WorkersPanel() {
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [updated, setUpdated] = useState<string>("");
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    const t = makeTriggers();

    const load = async () => {
      try {
        const list = await t.listWorkers();
        if (!alive) return;
        // One entry per worker address: keep the first, so a duplicate heartbeat cannot double a row.
        const seen = new Map<string, WorkerView>();
        for (const w of list) if (!seen.has(w.worker)) seen.set(w.worker, toView(w));
        setWorkers(sortViews([...seen.values()]));
        setError(null);
        setUpdated(new Date().toLocaleTimeString());
      } catch (e) {
        if (alive) setError(classifyError(e));
      } finally {
        if (alive) setLoaded(true);
      }
    };

    load();
    const timer = setInterval(load, 30_000);

    // Heartbeats arrive over the WebSocket between the 30 s refreshes.
    const stop = t.watch({
      minIntervalMs: 8000,
      onHeartbeat: (w) => {
        if (!alive) return;
        const view = toView(w);
        setWorkers((prev) =>
          sortViews([...prev.filter((p) => p.worker !== view.worker), view]),
        );
        setUpdated(new Date().toLocaleTimeString());
      },
      onError: (e) => {
        if (alive) setError(classifyError(e));
      },
    });

    return () => {
      alive = false;
      clearInterval(timer);
      stop();
    };
  }, []);

  const online = workers.filter((w) => w.online).length;

  return (
    <Box label="WORKERS">
      <p className="muted-small">
        {online} online / {workers.length} seen · refreshed every 30 s
        {updated ? ` · last update ${updated}` : ""}
      </p>
      {error && <p className="warn">{error}</p>}
      {!loaded && !error && <p className="dim">reading workers from Arkiv…</p>}
      {loaded && workers.length === 0 && !error && (
        <p className="dim">no workers have sent a heartbeat yet.</p>
      )}
      {workers.map((w) => (
        <div className="row" key={w.worker}>
          <span className={w.online ? "" : "dim"}>{w.online ? "● ONLINE" : "○ OFFLINE"}</span>
          <a href={`${EXPLORER}/address/${w.worker}`} target="_blank" rel="noopener noreferrer">
            {short(w.worker, 8, 6)}
          </a>
          <span>mode: {w.mode}</span>
          <span>last block: {w.lastBlock}</span>
          <span>actions: {w.actions.join(", ") || "none"}</span>
          <span className="dim">version: {w.version}</span>
          <span className={w.operatorVerified ? "" : "dim"}>
            {w.operatorVerified ? "operator verified" : "operator unverified"}
          </span>
        </div>
      ))}
    </Box>
  );
}
