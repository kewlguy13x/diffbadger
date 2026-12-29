import type { Feedback, Review } from "./types.ts";

type Row = Review & { costKnown?: boolean };
const key = (r: Pick<Row, "repoId" | "pr" | "shadow">, id: string) =>
  [r.repoId, r.pr, !!r.shadow, id].join("/");
export function quality(reviews: Row[], feedback: Feedback[]) {
  const rows = reviews.filter((r) => !r.question && r.status === "done");
  const findings = new Set(
    rows.flatMap((r) =>
      r.comments.flatMap((f) => (f.id ? [key(r, f.id)] : [])),
    ),
  );
  const applicable = feedback.filter((f) => findings.has(key(f, f.id)));
  const rated = applicable.filter((f) => !f.source);
  const inferred = applicable.filter((f) => f.source === "comment");
  const accepted = rated.filter((f) => f.verdict === "helpful").length;
  const falsePositives = rated.filter(
    (f) => f.verdict === "false-positive",
  ).length;
  const eligible = rows.reduce((n, r) => n + (r.coverage?.eligible ?? 0), 0);
  const assessed = rows.reduce((n, r) => n + (r.coverage?.assessed ?? 0), 0);
  const durations = rows.flatMap((r) =>
    r.durationMs === undefined ? [] : [r.durationMs],
  );
  const spend = reviews.filter((r) => !r.question);
  const elapsed = rows
    .flatMap((r) => (r.metrics ? [r.metrics.elapsedMs] : []))
    .sort((a, b) => a - b);
  const mid = Math.floor(elapsed.length / 2);
  const superseded = spend.filter((r) => r.status === "superseded");
  const hits = spend.reduce((total, r) => total + (r.metrics?.hits ?? 0), 0);
  const misses = spend.reduce(
    (total, r) => total + (r.metrics?.misses ?? 0),
    0,
  );
  return {
    medianMs: elapsed.length
      ? (elapsed[mid] + elapsed[Math.floor((elapsed.length - 1) / 2)]) / 2
      : null,
    p95Ms: elapsed.length
      ? elapsed[Math.ceil(elapsed.length * 0.95) - 1]
      : null,
    timed: elapsed.length,
    cacheRate: hits + misses ? hits / (hits + misses) : null,
    cacheReads: hits + misses,
    superseded: superseded.length,
    wastedCalls: superseded.reduce((n, r) => n + (r.metrics?.calls ?? 0), 0),
    wastedTokens: superseded.reduce(
      (n, r) => n + r.inputTokens + r.outputTokens,
      0,
    ),
    count: rows.length,
    accepted,
    rated: rated.length,
    inferred: {
      helpful: inferred.filter((f) => f.verdict === "helpful").length,
      falsePositive: inferred.filter((f) => f.verdict === "false-positive")
        .length,
      intentional: inferred.filter((f) => f.verdict === "intentional").length,
    },
    falsePositives,
    fixed: rows
      .flatMap((r) => r.progress ?? [])
      .filter((p) => p.state === "fixed").length,
    reopened: rows
      .flatMap((r) => r.comments)
      .filter((f) => f.state === "reopened").length,
    coverage: eligible ? assessed / eligible : null,
    duration: durations.length
      ? durations.reduce((a, b) => a + b, 0) / durations.length
      : null,
    perConfirmed:
      accepted && spend.every((r) => r.cost !== null && r.costKnown !== false)
        ? spend.reduce((n, r) => n + r.cost!, 0) / accepted
        : null,
  };
}
