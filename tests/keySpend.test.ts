// What each API key spent on the Providers page (keySpend in the portal store).
import assert from "node:assert/strict";
import { test } from "node:test";
import { keySpend, type Review } from "../src/frontend/data.ts";

type Call = { providerId?: string; cost?: number | null };
const review = (
  at: string,
  opts: { providerId?: string; calls?: Call[]; cost?: number | null },
): Review =>
  ({
    id: at,
    repoId: "r1",
    at,
    status: "done",
    providerId: opts.providerId,
    usage: opts.calls?.map((c) => ({
      inputTokens: 1,
      outputTokens: 1,
      model: "m",
      ...c,
    })),
    cost: opts.cost ?? 0,
    costKnown: opts.cost !== null && opts.cost !== undefined,
  }) as Review;

test("each key counts only the calls it served, so a fallback splits a review", () => {
  const reviews = [
    review("2026-12-20T10:00:00Z", {
      providerId: "b",
      calls: [
        { providerId: "a", cost: 0.1 },
        { providerId: "b", cost: 0.25 },
      ],
    }),
    review("2026-12-19T10:00:00Z", {
      providerId: "a",
      calls: [
        { providerId: "a", cost: 0.5 },
        { providerId: "a", cost: 0.5 },
      ],
    }),
  ];
  const a = keySpend(reviews, "a");
  const b = keySpend(reviews, "b");
  assert.equal(a.cost.toFixed(2), "1.10");
  assert.equal(a.reviews, 2);
  assert.equal(a.last?.at, "2026-12-20T10:00:00Z");
  assert.equal(b.cost.toFixed(2), "0.25");
  assert.equal(b.reviews, 1);
  assert.equal(keySpend(reviews, "c").reviews, 0);
  assert.equal(keySpend(reviews, "c").last, undefined);
});

test("an unpriced call makes that key's share unpriced, not zero", () => {
  const reviews = [
    review("2026-12-20T10:00:00Z", {
      calls: [
        { providerId: "a", cost: 0.1 },
        { providerId: "a", cost: null },
        { providerId: "b", cost: 0.2 },
      ],
    }),
  ];
  assert.deepEqual(
    { ...keySpend(reviews, "a"), last: undefined },
    { cost: 0, unpriced: 1, reviews: 1, last: undefined },
  );
  assert.equal(keySpend(reviews, "b").cost.toFixed(2), "0.20");
});

test("reviews without call records count whole for the key they name", () => {
  const reviews = [
    review("2026-12-20T10:00:00Z", { providerId: "a", cost: 0.3 }),
    review("2026-12-19T10:00:00Z", { providerId: "a", cost: null }),
    // Names no key: it cannot be attributed.
    review("2026-12-18T10:00:00Z", { cost: 0.9 }),
    // Calls without their own key fall back to the review's.
    review("2026-12-17T10:00:00Z", {
      providerId: "b",
      calls: [{ cost: 0.4 }],
    }),
  ];
  const a = keySpend(reviews, "a");
  assert.equal(a.cost.toFixed(2), "0.30");
  assert.equal(a.unpriced, 1);
  assert.equal(a.reviews, 2);
  assert.equal(keySpend(reviews, "b").cost.toFixed(2), "0.40");
});
