import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { fetchPriceList, parsePriceList } from "../src/server/prices.ts";

// Shaped like LiteLLM's model_prices_and_context_window.json: USD per token.
const LIST = {
  // The real file documents its fields in an entry like this one.
  sample_spec: {
    input_cost_per_token: "cost per input token",
    output_cost_per_token: "cost per output token",
    mode: "one of: chat, embedding, completion, image_generation",
  },
  "model-flat": {
    litellm_provider: "anthropic",
    mode: "chat",
    input_cost_per_token: 4e-6,
    output_cost_per_token: 2e-5,
    cache_read_input_token_cost: 2e-7,
  },
  "model-tiered": {
    mode: "chat",
    input_cost_per_token: 2e-6,
    output_cost_per_token: 1e-5,
    input_cost_per_token_above_272k_tokens: 4e-6,
    output_cost_per_token_above_272k_tokens: 1.5e-5,
    input_cost_per_token_above_100k_tokens: 3e-6,
    output_cost_per_token_above_100k_tokens: 1.2e-5,
    // Batch and priority variants are not standard rates.
    input_cost_per_token_above_272k_tokens_batches: 2e-6,
    input_cost_per_token_priority: 4e-6,
  },
  "vendor/model-flat": {
    mode: "chat",
    input_cost_per_token: 9e-6,
    output_cost_per_token: 9e-5,
  },
  "embed-1": {
    mode: "embedding",
    input_cost_per_token: 1e-7,
    output_cost_per_token: 0,
  },
  "no-output-price": { mode: "chat", input_cost_per_token: 1e-6 },
  "text-price": {
    mode: "chat",
    input_cost_per_token: "1e-6",
    output_cost_per_token: 1e-6,
  },
  absurd: { mode: "chat", input_cost_per_token: 1, output_cost_per_token: 1 },
  negative: {
    mode: "chat",
    input_cost_per_token: -1e-6,
    output_cost_per_token: 1e-6,
  },
};

test("parsePriceList converts per-token prices to per million and keeps tiers", () => {
  const { prices } = parsePriceList(LIST);
  assert.deepEqual(prices["model-flat"], { input: 4, output: 20 });
  assert.deepEqual(prices["model-tiered"], {
    input: 2,
    output: 10,
    tiers: [
      { above: 100_000, input: 3, output: 12 },
      { above: 272_000, input: 4, output: 15 },
    ],
  });
});

test("parsePriceList leaves out routed names, non-chat, malformed and implausible prices", () => {
  const list = parsePriceList(LIST);
  assert.deepEqual(Object.keys(list.prices).sort(), [
    "model-flat",
    "model-tiered",
  ]);
  // Models marked as something other than chat are named, so pickers skip them.
  assert.deepEqual(list.notChat.sort(), ["embed-1", "sample_spec"]);
  const empty = { prices: {}, notChat: [] };
  assert.deepEqual(parsePriceList(null), empty);
  assert.deepEqual(parsePriceList([1, 2]), empty);
});

async function serve(t: TestContext, status: number, body: string) {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/prices.json`;
}

test("fetchPriceList pulls and parses a list, and says why one is unusable", async (t) => {
  const good = await serve(t, 200, JSON.stringify(LIST));
  assert.deepEqual((await fetchPriceList(good)).prices["model-flat"], {
    input: 4,
    output: 20,
  });
  await assert.rejects(fetchPriceList(await serve(t, 503, "")), /answered 503/);
  await assert.rejects(
    fetchPriceList(await serve(t, 200, "<html>")),
    /not valid JSON/,
  );
  await assert.rejects(
    fetchPriceList(await serve(t, 200, "{}")),
    /no usable prices/,
  );
});
