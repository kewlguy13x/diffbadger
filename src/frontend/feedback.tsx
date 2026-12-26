// Feedback pieces: toasts, the saved mark, loading skeletons, status chips,
// trend pills and the theme switch.
import React, { useState, useSyncExternalStore } from "react";
import {
  Check,
  X,
  LoaderCircle,
  CircleCheck,
  CirclePause,
  TriangleAlert,
  ArrowUpRight,
  ArrowDownRight,
  Sun,
  Moon,
} from "lucide-react";
import { useSaveState, useStore } from "./data.ts";

// ---------- Toasts ----------
// One toast can move from "working" to "done" or "failed" instead of stacking a second one.

type Tone = "working" | "done" | "failed";
type Toast = { id: number; tone: Tone; text: string; leaving?: boolean };

let toasts: Toast[] = [];
let nextId = 1;
const toastListeners = new Set<() => void>();
const emit = () => toastListeners.forEach((l) => l());

function patch(id: number, change: Partial<Toast>) {
  toasts = toasts.map((t) => (t.id === id ? { ...t, ...change } : t));
  emit();
}
function dismiss(id: number) {
  patch(id, { leaving: true });
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  }, 220);
}
function scheduleDismiss(id: number) {
  setTimeout(() => dismiss(id), 3200);
}

export const toast = {
  done(text: string) {
    const id = nextId++;
    toasts = [...toasts.slice(-3), { id, tone: "done", text }];
    emit();
    scheduleDismiss(id);
  },
  fail(text: string) {
    const id = nextId++;
    toasts = [...toasts.slice(-3), { id, tone: "failed", text }];
    emit();
    setTimeout(() => dismiss(id), 6000);
  },
  // Show a working toast, run the step, then turn the same toast into the
  // result. Resolves true when the step worked.
  async run(
    working: string,
    done: string | (() => string),
    step: () => unknown,
  ) {
    const id = nextId++;
    toasts = [...toasts.slice(-3), { id, tone: "working", text: working }];
    emit();
    try {
      await step();
      patch(id, {
        tone: "done",
        text: typeof done === "string" ? done : done(),
      });
      scheduleDismiss(id);
      return true;
    } catch (error) {
      patch(id, {
        tone: "failed",
        text: error instanceof Error ? error.message : String(error),
      });
      setTimeout(() => dismiss(id), 6000);
      return false;
    }
  },
};

export function Toasts() {
  const list = useSyncExternalStore(
    (l) => {
      toastListeners.add(l);
      return () => toastListeners.delete(l);
    },
    () => toasts,
  );
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div
          key={t.id}
          className="toast"
          data-tone={t.tone}
          data-leaving={t.leaving}
        >
          <span className="toast-icon">
            {t.tone === "working" ? (
              <LoaderCircle className="spin" />
            ) : t.tone === "done" ? (
              <Check />
            ) : (
              <X />
            )}
          </span>
          <span>{t.text}</span>
          {t.tone !== "working" && (
            <button
              className="icon small"
              aria-label="Dismiss"
              onClick={() => dismiss(t.id)}
            >
              <X />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------- Saved mark ----------

export function SaveMark() {
  const state = useSaveState();
  return (
    <span className="save-mark" data-state={state} aria-live="polite">
      {state === "saving" && (
        <>
          <LoaderCircle className="spin" /> Saving…
        </>
      )}
      {state === "saved" && (
        <>
          <Check /> Saved
        </>
      )}
      {state === "error" && (
        <>
          <TriangleAlert /> Not saved
        </>
      )}
    </span>
  );
}

// ---------- Loading ----------
// Pages show a skeleton until the first snapshot arrives from the server.

export function useFirstLoad() {
  return !useStore().loaded;
}

function Skeleton(props: {
  w?: string | number;
  h?: number;
  className?: string;
}) {
  return (
    <span
      className={"skeleton " + (props.className ?? "")}
      style={{ width: props.w ?? "100%", height: props.h ?? 14 }}
      aria-hidden="true"
    />
  );
}

export function SkeletonHead() {
  return (
    <div className="page-head" aria-busy="true">
      <div className="skeleton-stack">
        <Skeleton w={180} h={28} />
        <Skeleton w={320} h={14} />
      </div>
    </div>
  );
}

export function SkeletonRows({
  rows = 4,
  cols = 4,
}: {
  rows?: number;
  cols?: number;
}) {
  return (
    <div className="table skeleton-table" aria-busy="true">
      {Array.from({ length: rows }, (_, r) => (
        <div className="skeleton-row" key={r}>
          {Array.from({ length: cols }, (_, c) => (
            <Skeleton key={c} w={c === 0 ? "70%" : "50%"} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function SkeletonCards({
  count = 3,
  h = 150,
}: {
  count?: number;
  h?: number;
}) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div
          className="card skeleton-card"
          key={i}
          style={{ height: h }}
          aria-hidden="true"
        >
          <Skeleton w="60%" />
          <Skeleton w="35%" h={26} />
          <Skeleton w="80%" />
        </div>
      ))}
    </>
  );
}

// ---------- Status chip ----------

export type Status = "on" | "paused" | "warn";
export function StatusChip({
  status,
  children,
}: {
  status: Status;
  children: React.ReactNode;
}) {
  const Icon =
    status === "on"
      ? CircleCheck
      : status === "paused"
        ? CirclePause
        : TriangleAlert;
  return (
    <span className="status" data-status={status}>
      <Icon />
      {children}
    </span>
  );
}

// ---------- Trend pill ----------
// Spend going up is the thing to watch, so up reads amber and down reads green.

export function ChangePill({
  change,
  label,
}: {
  change: number | null;
  label?: string;
}) {
  if (change === null || !isFinite(change)) return null;
  const up = change >= 0;
  return (
    <span className="pill" data-dir={up ? "up" : "down"} data-hint={label}>
      {up ? <ArrowUpRight /> : <ArrowDownRight />}
      {Math.abs(Math.round(change * 100))}%
    </span>
  );
}

// ---------- Theme ----------

function useTheme() {
  const [dark, setDark] = useState(
    () =>
      document.documentElement.dataset.theme === "dark" ||
      (!document.documentElement.dataset.theme &&
        matchMedia("(prefers-color-scheme: dark)").matches),
  );
  const flip = () => {
    const next = dark ? "light" : "dark";
    const apply = () => {
      document.documentElement.dataset.theme = next;
      setDark(!dark);
    };
    // Crossfade the whole page when the browser supports view transitions.
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => unknown;
    };
    if (
      doc.startViewTransition &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      doc.startViewTransition(apply);
    else apply();
    try {
      localStorage.setItem("diffbadger-theme", next);
    } catch {
      // Theme just won't persist.
    }
  };
  return { dark, flip };
}

// Top bar theme switch: a pressed toggle that shows the accent square in dark mode.
export function ThemeButton() {
  const { dark, flip } = useTheme();
  return (
    <button
      type="button"
      className="top-icon theme-toggle"
      onClick={flip}
      aria-label="Dark theme"
      aria-pressed={dark}
      data-hint={dark ? "Switch to light theme" : "Switch to dark theme"}
    >
      {dark ? <Moon /> : <Sun />}
    </button>
  );
}
