import type { Insights } from "./types.ts";

export function signalText(signal: Insights["signals"][number]) {
  if (!signal.stateReuse) return signal.reason;
  const { assessment } = signal;
  if (assessment?.outcome === "permitted")
    return "The repository permits reuse for matching inputs.";
  const context =
    assessment?.policy === "fresh"
      ? " A successful refresh is required after each edit."
      : assessment?.policy === "conflict"
        ? " The matching repository rules disagree."
        : "";
  const result =
    assessment?.outcome === "blocked"
      ? ` The model cites a possible guard at line ${assessment.guardLine}.`
      : assessment?.outcome === "reachable"
        ? " The model considers this sequence reachable."
        : " The model check was inconclusive.";
  return "Advisory only. " + signal.reason + context + result;
}
