"use client"

import type { LiveState } from "@/components/wallet-provider"
import { cn } from "@/lib/utils"

const LABEL: Record<LiveState, string> = {
  off: "Not connected",
  connecting: "Connecting",
  live: "Live",
  reconnecting: "Reconnecting",
}

/** Shows whether Arkiv's live feed (watch) is connected. Announced politely to screen readers. */
export function LiveIndicator({ state }: { state: LiveState }) {
  return (
    <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-xs text-muted-foreground">
      <span
        aria-hidden
        className={cn(
          "size-2 rounded-full",
          state === "live" && "bg-emerald-500",
          state === "reconnecting" && "animate-pulse bg-amber-500",
          state === "connecting" && "animate-pulse bg-muted-foreground",
          state === "off" && "bg-muted-foreground/40",
        )}
      />
      {LABEL[state]}
    </span>
  )
}
