"use client";

import { useEffect } from "react";

export type ToastTone = "ok" | "warn" | "info";
export type ToastInput = { tone: ToastTone; title: string; body?: string };
export type Toast = ToastInput & { id: string };

const TONE: Record<ToastTone, string> = {
  ok: "bg-cyan",
  warn: "bg-pink",
  info: "bg-yellow",
};

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: (id: string) => void }) {
  useEffect(() => {
    const id = setTimeout(() => onDismiss(toast.id), 6000);
    return () => clearTimeout(id);
  }, [toast.id, onDismiss]);

  return (
    <div className={`brut w-full p-4 ${TONE[toast.tone]}`}>
      <div className="flex items-start justify-between gap-3">
        <p className="font-bold">{toast.title}</p>
        <button
          type="button"
          aria-label="Dismiss notification"
          onClick={() => onDismiss(toast.id)}
          className="brut-btn px-2 py-0 leading-none bg-white"
        >
          x
        </button>
      </div>
      {toast.body && <p className="mt-1 text-sm">{toast.body}</p>}
    </div>
  );
}

export function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: string) => void }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-4 bottom-4 z-50 flex flex-col gap-3 sm:left-auto sm:right-6 sm:w-96"
    >
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
