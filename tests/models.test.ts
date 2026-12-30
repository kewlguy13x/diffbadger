import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ModelError,
  cleanAnswer,
  review,
  testRoute,
  type ModelRoute,
  type Urls,
} from "../src/server/models.ts";
import { startFakeModel } from "./fakes/model.ts";

const ANTHROPIC_KEY = "sk-test-anthropic-0001";
const OPENAI_KEY = "sk-test-openai-0002";
const BAD_KEY = "sk-test-wrong-9999";

const SYSTEM = "You review diffs.";
// The numbered diff format planDiff produces, with two marked bugs and one clean line.
const USER = [
  "Pull request #7: Add retry",
  "## src/retry.ts (modified)",
  "@@ -10,3 +10,4 @@",
  "   10   const a = 1;",
  "   11 + let tries = 0; // BUG(high): tries never resets FIX: tries = 0 inside the loop",
  "   12 + const b = 2;",
  "   13 + // BUG(low): typo in name",
  "      - const c = 3;",
].join("\n");

async function fake(t: TestContext) {
  const model = await startFakeModel();
  t.after(() => model.close());
  const urls: Urls = { anthropicUrl: model.url, openaiUrl: model.openaiUrl };
  return { model, urls };
}

async function rejection(p: Promise<unknown>): Promise<ModelError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof ModelError, `expected ModelError, got ${String(e)}`);
    return e;
  }
  assert.fail("expected the call to reject");
}

test("testRoute lists an Anthropic key's models newest first, across pages", async (t) => {
  const { urls } = await fake(t);
  const out = await testRoute({ kind: "Anthropic", key: ANTHROPIC_KEY }, urls);
  assert.equal(out.detail, "3 models available");
  assert.deepEqual(out.models, [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]);
});

test("OpenAI lists keep chat models only; compatible servers keep all", async (t) => {
  const { model, urls } = await fake(t);
  // The price list says which models are not for chat.
  const notChat = new Set(["text-embedding-4", "gpt-6-realtime"]);
  const openai = await testRoute(
    { kind: "OpenAI", key: OPENAI_KEY },
    urls,
    notChat,
  );
  // No embeddings, realtime or dated snapshots; newest first.
  assert.deepEqual(openai.models, ["gpt-6.2-sol", "gpt-6-luna"]);
  assert.equal(openai.detail, "2 models available");
  // Without a price list only dated snapshots are left out.
  const unfiltered = await testRoute({ kind: "OpenAI", key: OPENAI_KEY }, urls);
  assert.equal(unfiltered.models.length, 4);
  // Trailing slashes on the base URL are tolerated.
  const compat: ModelRoute = {
    kind: "OpenAI-compatible",
    key: OPENAI_KEY,
    baseUrl: model.openaiUrl + "//",
  };
  const local = await testRoute(compat, urls);
  assert.equal(local.models.length, 5);
});

test("testRoute rejects a bad key as a non-retryable error without the key", async (t) => {
  const { model, urls } = await fake(t);
  const routes: ModelRoute[] = [
    { kind: "Anthropic", key: BAD_KEY },
    { kind: "OpenAI", key: BAD_KEY },
    { kind: "OpenAI-compatible", key: BAD_KEY, baseUrl: model.openaiUrl },
  ];
  for (const route of routes) {
    const e = await rejection(testRoute(route, urls));
    assert.equal(e.status, 401);
    assert.equal(e.retryable, false);
    assert.equal(e.message, "The provider rejected the API key");
    assert.ok(!e.message.includes(BAD_KEY));
  }
});

test("testRoute requires a base URL for OpenAI-compatible keys", async (t) => {
  const { urls } = await fake(t);
  const e = await rejection(
    testRoute({ kind: "OpenAI-compatible", key: OPENAI_KEY }, urls),
  );
  assert.equal(e.retryable, false);
  assert.match(e.message, /base URL/);
});

test("review over the Anthropic API returns cleaned findings and token counts", async (t) => {
  const { model, urls } = await fake(t);
  const answer = await review(
    { kind: "Anthropic", key: ANTHROPIC_KEY },
    urls,
    "claude-sonnet-5-5",
    SYSTEM,
    USER,
  );
  assert.equal(answer.summary, "Reviewed and found problems.");
  assert.deepEqual(answer.findings, [
    {
      path: "src/retry.ts",
      line: 11,
      severity: "high",
      title: "tries never resets",
      body: "This line is marked as a bug: tries never resets.",
      fix: "tries = 0 inside the loop",
    },
    {
      path: "src/retry.ts",
      line: 13,
      severity: "low",
      title: "typo in name",
      body: "This line is marked as a bug: typo in name.",
      fix: "",
    },
  ]);
  assert.equal(
    answer.inputTokens,
    Math.ceil((USER.length + SYSTEM.length) / 4),
  );
  assert.equal(answer.outputTokens, 50 + 2 * 40);
  assert.equal(model.requests.length, 1);
  assert.deepEqual(model.requests[0], {
    api: "anthropic",
    model: "claude-sonnet-5-5",
    system: SYSTEM,
    user: USER,
    structured: true,
  });
});

test("an Anthropic refusal or a cut-off answer is a clear, non-retryable error", async (t) => {
  const { model, urls } = await fake(t);
  const route: ModelRoute = { kind: "Anthropic", key: ANTHROPIC_KEY };
  model.stopNext("refusal");
  const refused = await rejection(
    review(route, urls, "claude-opus-5-5", SYSTEM, USER),
  );
  assert.match(refused.message, /declined/);
  assert.equal(refused.retryable, false);
  model.stopNext("max_tokens");
  const usage: unknown[] = [];
  const cut = await rejection(
    review(route, urls, "claude-opus-5-5", SYSTEM, USER, undefined, (call) =>
      usage.push(call),
    ),
  );
  assert.deepEqual(usage, [{ inputTokens: 10, outputTokens: 10 }]);
  assert.match(cut.message, /ran out of room/);
  assert.equal(cut.retryable, false);
  // The next call answers normally again.
  const ok = await review(route, urls, "claude-opus-5-5", SYSTEM, USER);
  assert.equal(ok.findings.length, 2);
});

test("review over the OpenAI API uses structured output", async (t) => {
  const { model, urls } = await fake(t);
  const answer = await review(
    { kind: "OpenAI", key: OPENAI_KEY },
    urls,
    "gpt-6-luna",
    SYSTEM,
    USER,
  );
  assert.equal(answer.summary, "Reviewed the change.");
  assert.deepEqual(
    answer.findings.map((f) => [f.path, f.line, f.severity]),
    [
      ["src/retry.ts", 11, "high"],
      ["src/retry.ts", 13, "low"],
    ],
  );
  assert.equal(
    answer.inputTokens,
    Math.ceil((SYSTEM.length + USER.length) / 4),
  );
  assert.equal(answer.outputTokens, 60 + 2 * 40);
  assert.equal(model.requests.length, 1);
  assert.equal(model.requests[0].structured, true);
  assert.equal(model.requests[0].system, SYSTEM);
});

test("an OpenAI answer whose finding contains a code fence still parses", async (t) => {
  const { urls } = await fake(t);
  const answer = await review(
    { kind: "OpenAI", key: OPENAI_KEY },
    urls,
    "gpt-6-luna",
    SYSTEM,
    "## a.ts (added)\n    1 + run(); // BUG(high): Wrap it as ```ts run() ```",
  );
  assert.equal(answer.malformed, undefined);
  assert.equal(answer.findings.length, 1);
  assert.match(answer.findings[0].body, /```ts run\(\) ```/);
});

test("an OpenAI-compatible server without json_schema support falls back to plain text", async (t) => {
  const { model, urls } = await fake(t);
  model.plainTextOnly(true);
  const route: ModelRoute = {
    kind: "OpenAI-compatible",
    key: OPENAI_KEY,
    baseUrl: model.openaiUrl,
  };
  const answer = await review(route, urls, "local-model", SYSTEM, USER);
  assert.equal(answer.findings.length, 2);
  assert.equal(answer.findings[0].fix, "tries = 0 inside the loop");
  // The rejected structured call is not recorded by the fake; only the fallback is.
  assert.equal(model.requests.length, 1);
  const sent = model.requests[0];
  assert.equal(sent.structured, false);
  assert.ok(sent.system.startsWith(SYSTEM));
  assert.match(
    sent.system,
    /Answer with only a JSON object matching this schema/,
  );
  assert.equal(sent.user, USER);
  assert.equal(
    answer.inputTokens,
    Math.ceil((sent.system.length + USER.length) / 4),
  );
});

test("the plain-text fallback is only for OpenAI-compatible endpoints", async (t) => {
  const { model, urls } = await fake(t);
  model.plainTextOnly(true);
  const e = await rejection(
    review(
      { kind: "OpenAI", key: OPENAI_KEY },
      urls,
      "gpt-6.2-sol",
      SYSTEM,
      USER,
    ),
  );
  assert.equal(e.status, 400);
  assert.equal(e.retryable, false);
  assert.match(e.message, /response_format is not supported/);
  assert.equal(model.requests.length, 0);
});

test("rate limits and server errors are retryable", async (t) => {
  const { model, urls } = await fake(t);
  for (const status of [429, 500, 502, 503]) {
    model.failNext(status);
    const e = await rejection(
      review(
        { kind: "Anthropic", key: ANTHROPIC_KEY },
        urls,
        "m",
        SYSTEM,
        USER,
      ),
    );
    assert.equal(e.status, status);
    assert.equal(e.retryable, true, `status ${status}`);
  }
  model.failNext(503);
  const e = await rejection(
    review({ kind: "OpenAI", key: OPENAI_KEY }, urls, "m", SYSTEM, USER),
  );
  assert.equal(e.retryable, true);
  assert.equal(e.message, "The provider had an error (503)");
  // The failure budget is spent, so the next call succeeds.
  const ok = await review(
    { kind: "Anthropic", key: ANTHROPIC_KEY },
    urls,
    "m",
    SYSTEM,
    USER,
  );
  assert.equal(ok.findings.length, 2);
});

test("bad keys and refused requests are not retryable", async (t) => {
  const { model, urls } = await fake(t);
  const bad = await rejection(
    review({ kind: "Anthropic", key: BAD_KEY }, urls, "m", SYSTEM, USER),
  );
  assert.equal(bad.status, 401);
  assert.equal(bad.retryable, false);

  model.failNext(400);
  const refused = await rejection(
    review({ kind: "OpenAI", key: OPENAI_KEY }, urls, "m", SYSTEM, USER),
  );
  assert.equal(refused.status, 400);
  assert.equal(refused.retryable, false);
  assert.equal(
    refused.message,
    "The provider refused the request (400): simulated failure",
  );

  model.failNext(404);
  const missing = await rejection(
    review({ kind: "Anthropic", key: ANTHROPIC_KEY }, urls, "m", SYSTEM, USER),
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.retryable, false);
  assert.match(missing.message, /^Model or endpoint not found/);
});

test("an OpenAI-compatible 400 that persists is reported after one plain-text retry", async (t) => {
  const { model, urls } = await fake(t);
  model.failNext(400, 2);
  const route: ModelRoute = {
    kind: "OpenAI-compatible",
    key: OPENAI_KEY,
    baseUrl: model.openaiUrl,
  };
  const e = await rejection(review(route, urls, "m", SYSTEM, USER));
  assert.equal(e.status, 400);
  assert.equal(e.retryable, false);
  // Both calls were consumed: a third call succeeds.
  const ok = await review(route, urls, "m", SYSTEM, USER);
  assert.equal(ok.findings.length, 2);
});

test("an unreachable provider is a retryable error", async (t) => {
  const { model, urls } = await fake(t);
  await model.close();
  const e = await rejection(
    review({ kind: "Anthropic", key: ANTHROPIC_KEY }, urls, "m", SYSTEM, USER),
  );
  assert.equal(e.status, 0);
  assert.equal(e.retryable, true);
  assert.equal(e.message, "Could not reach the provider");
});

test("error messages never contain the API key", async (t) => {
  const { model, urls } = await fake(t);
  const routes: ModelRoute[] = [
    { kind: "Anthropic", key: ANTHROPIC_KEY },
    { kind: "OpenAI", key: OPENAI_KEY },
    { kind: "OpenAI-compatible", key: OPENAI_KEY, baseUrl: model.openaiUrl },
  ];
  for (const route of routes)
    for (const status of [400, 403, 404, 429, 500]) {
      model.failNext(status, 2);
      const e = await rejection(review(route, urls, "m", SYSTEM, USER));
      model.failNext(null);
      assert.ok(
        !e.message.includes(route.key),
        `${route.kind} ${status}: ${e.message}`,
      );
      assert.ok(!String(e.stack).includes(route.key));
    }
  for (const key of [ANTHROPIC_KEY, OPENAI_KEY]) {
    const e = await rejection(
      review({ kind: "Anthropic", key: key + "x" }, urls, "m", SYSTEM, USER),
    );
    assert.ok(!e.message.includes(key));
  }
});

test("cleanAnswer drops malformed findings and trims fields", () => {
  const out = cleanAnswer({
    summary: "s".repeat(3000),
    findings: [
      {
        path: "/src/a.ts",
        line: "12",
        severity: "medium",
        title: "t".repeat(300),
        body: "b",
        fix: 5,
      },
      {
        path: "src/a.ts",
        line: 0,
        severity: "high",
        title: "zero line",
        body: "b",
      },
      {
        path: "src/a.ts",
        line: 1.5,
        severity: "high",
        title: "fractional",
        body: "b",
      },
      {
        path: "src/a.ts",
        line: 3,
        severity: "urgent",
        title: "unknown severity",
        body: "b",
      },
      { path: 7, line: 3, severity: "low", title: "numeric path", body: "b" },
      { path: "src/a.ts", line: 3, severity: "low", title: "no body" },
      "not an object",
    ],
  });
  assert.equal(out.summary.length, 2000);
  assert.equal(out.malformed, true);
  assert.deepEqual(out.findings, [
    {
      path: "src/a.ts",
      line: 12,
      severity: "medium",
      title: "t".repeat(200),
      body: "b",
      fix: "",
    },
  ]);
});

test("cleanAnswer rejects answers that are not a review as retryable", () => {
  for (const raw of [
    undefined,
    null,
    "text",
    { summary: "x" },
    { findings: "none" },
  ]) {
    assert.throws(
      () => cleanAnswer(raw),
      (e: unknown) =>
        e instanceof ModelError &&
        e.retryable &&
        /not a review/.test(e.message),
    );
  }
  assert.deepEqual(cleanAnswer({ findings: [] }), {
    summary: "",
    findings: [],
  });
});

test("cleanAnswer drops null and non-object findings instead of throwing", () => {
  const out = cleanAnswer({
    summary: "ok",
    findings: [
      null,
      7,
      "x",
      { path: "a.ts", line: 1, severity: "high", title: "t", body: "b" },
    ],
  });
  assert.equal(out.findings.length, 1);
});

test("reasoning effort is opt-in and uses the endpoint's wire format on every attempt", async (t) => {
  const urls = {
    anthropicUrl: "https://anthropic.test",
    openaiUrl: "https://openai.test",
  };
  const answer = JSON.stringify({ summary: "ok", findings: [] });
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    if (url.endsWith("/v1/messages"))
      return Response.json({ content: [{ type: "text", text: answer }] });
    if (url.startsWith("https://openrouter.ai/") && body.response_format)
      return new Response(null, { status: 400 });
    return Response.json({ choices: [{ message: { content: answer } }] });
  });
  const run = (route: Omit<ModelRoute, "key">) =>
    review({ ...route, key: "dummy" }, urls, "model", SYSTEM, USER);
  const router = {
    kind: "OpenAI-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
  } as const;
  await run({ kind: "Anthropic" });
  await run({ kind: "OpenAI" });
  await run(router);
  for (const body of requests) {
    assert.ok(!("reasoning_effort" in body || "reasoning" in body));
    assert.ok(!("effort" in ((body.output_config ?? {}) as object)));
  }
  requests.length = 0;
  await run({ kind: "Anthropic", reasoningEffort: "low" });
  await run({ kind: "OpenAI", reasoningEffort: "medium" });
  await run({ ...router, reasoningEffort: "high" });
  await run({
    ...router,
    baseUrl: "https://openrouter.ai.example/v1",
    reasoningEffort: "low",
  });
  assert.equal(requests.length, 5);
  assert.match(JSON.stringify(requests[0].output_config), /"effort":"low"/);
  assert.match(
    JSON.stringify(requests[0].output_config),
    /"type":"json_schema"/,
  );
  assert.equal(requests[1].reasoning_effort, "medium");
  for (const body of requests.slice(2, 4)) {
    assert.deepEqual(body.reasoning, { effort: "high" });
    assert.ok(!("reasoning_effort" in body));
  }
  assert.equal(requests[4].reasoning_effort, "low");
});

test("focused sections accept only requested, complete proposals and never substitute for verification", () => {
  const proposal = {
    path: "x.ts",
    line: 5,
    severity: "high",
    title: "Wrong target",
    body: "Drops shared data",
    fix: "",
  };
  const section = { evidence: "selector matches both", findings: [proposal] };
  const response = { findings: [], cleanup: section, binding: section };
  assert.deepEqual(cleanAnswer(response).findings, []);
  assert.deepEqual(cleanAnswer(response, ["cleanup"]).findings, [proposal]);
  for (const cleanup of [
    null,
    {},
    { ...section, evidence: "  " },
    { ...section, findings: [null] },
  ]) {
    const answer = cleanAnswer({ ...response, findings: [proposal], cleanup }, [
      "cleanup",
    ]);
    assert.equal(answer.malformed, true);
    assert.deepEqual(answer.findings, [proposal]);
  }
});

test("state reviews and focused checks request structured decisions across providers and compatible retries", async (t) => {
  const urls = {
    anthropicUrl: "https://provider.invalid",
    openaiUrl: "https://provider.invalid",
  };
  const check = {
    path: "src/app.ts",
    comparison: 7,
    outcome: "blocked",
    guardLine: 6,
    guard: "if (pending) return;",
  };
  const proposal = {
    path: "store.ts",
    line: 9,
    severity: "medium",
    title: "Stale display",
    body: "Drops an accepted edit",
    fix: "",
  };
  const content = JSON.stringify({
    summary: "ok",
    findings: [],
    ordering: { evidence: "Earlier timestamp ignored", findings: [proposal] },
    stateChecks: [check, null, { ...check, comparison: "7" }],
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init.body));
    const wire =
      body.output_config?.format.schema ??
      body.response_format?.json_schema.schema;
    if (wire) {
      assert.ok(wire.required.includes("stateChecks"));
      assert.ok(wire.required.includes("ordering"));
      assert.deepEqual(wire.properties.ordering.required, [
        "evidence",
        "findings",
      ]);
      assert.deepEqual(
        wire.properties.ordering.properties.findings,
        wire.properties.findings,
      );
      assert.ok(!("binding" in wire.properties));
    } else {
      assert.match(body.messages[0].content, /stateChecks/);
      assert.match(body.messages[0].content, /"ordering"/);
    }
    if (url.endsWith("/v1/messages"))
      return Response.json({ content: [{ type: "text", text: content }] });
    if (url.startsWith("https://compatible.invalid") && wire)
      return new Response(null, { status: 400 });
    return Response.json({ choices: [{ message: { content } }] });
  });
  for (const kind of ["Anthropic", "OpenAI", "OpenAI-compatible"] as const) {
    const result = await review(
      { kind, key: "dummy", baseUrl: "https://compatible.invalid" },
      urls,
      "test",
      SYSTEM,
      USER,
      undefined,
      undefined,
      undefined,
      true,
      ["ordering"],
    );
    assert.deepEqual(result.stateChecks, [check]);
    assert.deepEqual(result.findings, [proposal]);
  }
  assert.equal(calls, 4);
});
