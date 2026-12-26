// The cost shown at the end of a model dropdown (modelCost in the portal store).
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelCost, type Review } from "../src/frontend/data.ts";

const day = 86_400_000;
const review = (repoId: string, daysAgo: number): Review =>
  ({
    repoId,
    status: "done",
    at: new Date(Date.now() - daysAgo * day).toISOString(),
    inputTokens: 100_000,
    outputTokens: 10_000,
  }) as Review;
const priced = (at: string | null = "2026-12-20T00:00:00Z") => ({
  at,
  models: { "model-a": { input: 3, output: 15 } },
});

test("no model, no cost", () => {
  assert.equal(modelCost([], "", "r1", priced()), null);
});

test("an unpriced model says why, before and after prices are pulled", () => {
  const before = modelCost([], "model-b", "r1", { at: null, models: {} });
  assert.equal(before?.text, "No price known");
  assert.match(before!.hint, /^Prices have not been pulled yet, /);
  const after = modelCost([], "model-b", "r1", priced());
  assert.equal(after?.text, "No price known");
  assert.match(after!.hint, /^The price list has no price for this model, /);
});

test("with no reviews anywhere, the estimate uses the default size and 20 a month", () => {
  // 30,000 input and 2,500 output tokens at $3 and $15 per million.
  const cost = modelCost([], "model-a", "r1", priced());
  assert.equal(cost?.text, "$0.13/PR · $2.55/mo");
  assert.match(cost!.hint, /your average pull request size/);
  assert.match(
    cost!.hint,
    /\$3 per million input tokens, \$15 per million output/,
  );
  assert.match(cost!.hint, /Prices updated /);
});

test("a repository with recent reviews is estimated from its own", () => {
  // Two recent reviews of 100,000 in and 10,000 out; the old one is ignored.
  const reviews = [review("r1", 1), review("r1", 5), review("r1", 40)];
  const cost = modelCost(reviews, "model-a", "r1", priced());
  assert.equal(cost?.text, "$0.45/PR · $0.90/mo");
  assert.match(cost!.hint, /at 2 pull requests/);
  assert.match(cost!.hint, /this repository's pull request size/);
});

test("a repository without reviews, or no repository, uses the average of the others", () => {
  const reviews = [review("r1", 1), review("r1", 5)];
  for (const repoId of ["r2", undefined]) {
    const cost = modelCost(reviews, "model-a", repoId, priced());
    assert.equal(cost?.text, "$0.45/PR · $0.90/mo");
    assert.match(cost!.hint, /your average pull request size/);
  }
});

test("tiered prices and unknown price dates show in the hint", () => {
  const prices = {
    at: null,
    models: {
      "model-a": {
        input: 3,
        output: 15,
        tiers: [{ above: 200_000, input: 6, output: 22.5 }],
      },
    },
  };
  const cost = modelCost([], "model-a", "r1", prices);
  assert.match(cost!.hint, /Higher rates past 200,000 prompt tokens/);
  assert.doesNotMatch(cost!.hint, /Prices updated/);
});
