import type { ReviewMetrics } from "../shared/types.ts";

export class Superseded extends Error {}

export function reviewTimer(
  start: number,
  event: number,
  due: number,
  attempt = 1,
) {
  const metrics: ReviewMetrics = {
    elapsedMs: 0,
    settleMs: attempt === 1 ? Math.max(0, due - event) : 0,
    queueMs: Math.max(0, start - due),
    hostMs: 0,
    analysisMs: 0,
    verificationMs: 0,
    publishMs: 0,
    calls: 0,
    hits: 0,
    misses: 0,
  };

  async function time<T>(
    phase: "hostMs" | "analysisMs" | "verificationMs" | "publishMs",
    work: () => Promise<T>,
  ) {
    const before = performance.now();
    try {
      return await work();
    } finally {
      metrics[phase] += Math.round(performance.now() - before);
    }
  }
  return {
    metrics,
    time,
    snapshot: () => ({
      ...metrics,
      elapsedMs: Math.max(0, Date.now() - event),
    }),
  };
}
