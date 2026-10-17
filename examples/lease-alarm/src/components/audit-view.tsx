"use client";

import type { AuditTrail } from "arkiv-triggers";
import { blockDate, type Clock } from "@/lib/arkiv";

function when(clock: Clock | undefined, block: bigint): string {
  const at = clock ? ` · about ${blockDate(clock, block).toLocaleString()}` : "";
  return `block ${block.toString()}${at}`;
}

type Event = { key: string; title: string; detail: string };

/** What the chain says happened to one rule: created, claimed, fired, with the Telegram message ID. */
export function AuditView({ trail, clock }: { trail: AuditTrail; clock?: Clock }) {
  const events: Event[] = [
    { key: "created", title: "Created", detail: when(clock, trail.rule.createdAt) },
  ];

  if (trail.rule.trigger.on === "block") {
    events.push({ key: "fireat", title: "Set to fire", detail: when(clock, trail.rule.trigger.fireAt) });
  } else {
    events.push({
      key: "target",
      title: "Timer ends",
      detail: trail.targetExpiresAt !== undefined ? when(clock, trail.targetExpiresAt) : "unknown",
    });
  }

  if (trail.deadline !== undefined) {
    events.push({ key: "deadline", title: "Deadline", detail: when(clock, trail.deadline) });
  }

  trail.claims.forEach((c, i) => {
    events.push({
      key: `claim-${i}`,
      title: "Claimed",
      detail: `by worker ${c.worker.slice(0, 10)}... until block ${c.expiresAt.toString()}`,
    });
  });

  trail.receipts.forEach((r) => {
    const parts = [
      when(clock, r.firedAt),
      r.result.messageId !== undefined ? `Telegram message #${r.result.messageId}` : "",
      r.reason ? `reason: ${r.reason}` : "",
    ].filter(Boolean);
    events.push({ key: r.key, title: `Receipt: ${r.status}`, detail: parts.join(" · ") });
  });

  return (
    <div className="space-y-3">
      <ol className="space-y-3 border-l-3 border-black pl-5">
        {events.map((e) => (
          <li key={e.key} className="relative">
            <span aria-hidden="true" className="absolute -left-[1.7rem] top-1 h-3 w-3 border-2 border-black bg-yellow" />
            <p className="font-bold">{e.title}</p>
            <p className="break-words text-sm">{e.detail}</p>
          </li>
        ))}
      </ol>
      <p className="text-xs">
        Only block numbers, claims and receipts are shown. The chat code is sealed and never appears here.
      </p>
    </div>
  );
}
