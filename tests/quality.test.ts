import { test } from "node:test";
import assert from "node:assert/strict";
import { quality } from "../src/shared/quality.ts";
import type { Review, Feedback } from "../src/shared/types.ts";

test("quality uses explicit feedback, unique findings per PR, line-weighted coverage and known prices", () => {
  const row = {
    repoId: "a",
    pr: 1,
    status: "done",
    cost: 1,
    comments: [{ id: "a" }],
    coverage: { eligible: 4, assessed: 2 },
    durationMs: 100,
  } as Review;
  const feedback = [
    { repoId: "a", pr: 1, id: "a", verdict: "helpful", shadow: false },
    { repoId: "a", pr: 1, id: "a", verdict: "false-positive", shadow: true },
  ] as Feedback[];
  const result = quality(
    [
      row,
      {
        ...row,
        coverage: {
          eligible: 1,
          assessed: 1,
          partial: false,
          batches: 1,
          gaps: [],
        },
      },
      { ...row, question: "ask", cost: 100 },
    ],
    feedback,
  );
  assert.equal(result.accepted, 1);
  assert.equal(result.rated, 1);
  assert.equal(result.coverage, 3 / 5);
  assert.equal(result.perConfirmed, 2);
  assert.equal(quality([{ ...row, cost: null }], feedback).perConfirmed, null);
});

test("quality separates elapsed latency, discarded work and cache lookups from old rows and questions", () => {
  const row = {
    status: "done",
    cost: 1,
    comments: [],
    inputTokens: 30,
    outputTokens: 2,
    metrics: { elapsedMs: 100, calls: 2, hits: 3, misses: 1 },
  } as unknown as Review;
  const measured = Array.from({ length: 20 }, (_, i) => ({
    ...row,
    metrics: { ...row.metrics!, elapsedMs: (20 - i) * 100 },
  }));
  const result = quality(
    [
      ...measured,
      { ...row, metrics: undefined },
      { ...row, status: "superseded" },
      { ...row, question: "ask" },
    ],
    [],
  );
  assert.equal(result.medianMs, 1050);
  assert.equal(result.p95Ms, 1900);
  assert.equal(result.timed, 20);
  assert.equal(result.cacheRate, 0.75);
  assert.equal(result.wastedCalls, 2);
  assert.equal(result.wastedTokens, 32);
  assert.equal(quality([], []).medianMs, null);
  assert.equal(quality([], []).cacheRate, null);
});

test("comment estimates are distinct from explicit ratings and confirmed cost", () => {
  const row = {
    repoId: "r",
    pr: 1,
    status: "done",
    cost: 1,
    comments: [{ id: "a" }, { id: "b" }, { id: "c" }],
  } as Review;
  const feedback = ["helpful", "false-positive", "intentional"].map(
    (verdict, i) => ({
      repoId: "r",
      pr: 1,
      id: "abc"[i],
      verdict,
      source: "comment",
      shadow: false,
    }),
  ) as Feedback[];
  const result = quality([row], feedback);
  assert.deepEqual(result.inferred, {
    helpful: 1,
    falsePositive: 1,
    intentional: 1,
  });
  assert.equal(result.accepted, 0);
  assert.equal(result.rated, 0);
  assert.equal(result.perConfirmed, null);
});
