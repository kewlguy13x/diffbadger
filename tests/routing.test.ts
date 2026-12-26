import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewer } from "../src/server/routing.ts";
import type { Repository } from "../src/shared/types.ts";

test("two malformed replies trigger only the approved fallback, charging each route at its own rate", async (t) => {
  const fallback = { providerId: "b", model: "second" };
  const repo = {
    providerId: "a",
    model: "first",
    options: { fallback },
  } as Repository;
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const { model } = JSON.parse(String(init.body));
      calls.push(model);
      return Response.json({
        choices: [
          {
            message: {
              content:
                model === "first"
                  ? "invalid"
                  : JSON.stringify({ summary: "ok", findings: [] }),
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      });
    },
  );
  const route = reviewer(
    repo,
    { openaiUrl: "http://127.0.0.1", anthropicUrl: "" },
    () => repo,
    () => ({ key: "dummy", kind: "OpenAI" }),
  );
  await route.ask("", "");
  assert.deepEqual(calls, ["first", "first", "second"]);
  assert.equal(route.totals({ first: { input: 1, output: 2 } }).cost, null);
  const total = route.totals({
    first: { input: 1, output: 2 },
    second: { input: 2, output: 4 },
  });
  assert.equal(total.cost, 480 / 1e6);
  assert.equal(route.totals({}).cost, total.cost);
  assert.equal(total.usage[0].cost, 120 / 1e6);
  assert.equal(total.providerId, "b");
  assert.equal(total.usage[1].providerId, "a");
  repo.options = {};
  await assert.rejects(route.ask("", ""), /no longer approved/);
  assert.equal(calls.length, 3);
});

test("a filtered completion is terminal even with an approved fallback", async (t) => {
  const repo = {
    providerId: "a",
    model: "first",
    options: { fallback: { providerId: "b", model: "second" } },
  } as Repository;
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      choices: [
        { finish_reason: "content_filter", message: { content: null } },
      ],
    }),
  );
  const route = reviewer(
    repo,
    { openaiUrl: "http://127.0.0.1", anthropicUrl: "" },
    () => repo,
    () => ({ key: "dummy", kind: "OpenAI" }),
  );
  await assert.rejects(route.ask("", ""), /refused/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("an answer with one dropped finding is kept without switching to the fallback", async (t) => {
  const repo = {
    providerId: "a",
    model: "first",
    options: { fallback: { providerId: "b", model: "second" } },
  } as Repository;
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)).model);
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "ok",
                findings: [
                  {
                    path: "a.ts",
                    line: 1,
                    severity: "high",
                    title: "Kept",
                    body: "Breaks.",
                    fix: "",
                  },
                  { path: "a.ts", line: "nope" },
                ],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    },
  );
  const route = reviewer(
    repo,
    { openaiUrl: "http://127.0.0.1", anthropicUrl: "" },
    () => repo,
    () => ({ key: "dummy", kind: "OpenAI" }),
  );
  const answer = await route.ask("", "");
  assert.equal(answer.malformed, true);
  assert.equal(answer.findings.length, 1);
  assert.deepEqual(calls, ["first"]);
  assert.equal(route.reason, undefined);
});
