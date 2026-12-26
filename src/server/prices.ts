// Model prices pulled from a public price list, so no price lives in the code.
// The default source is LiteLLM's model_prices_and_context_window.json, which
// lists per-token prices for each provider's models by their API names.
import type { ModelPrice } from "../shared/types.ts";

const MAX_BYTES = 64 * 1024 * 1024;
// No real model costs this much; a larger number means the list is broken.
const MAX_PER_MILLION = 10_000;

type Entry = Record<string, unknown>;

const perMillion = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value * 1_000_000 * 1e6) / 1e6
    : null;

export type PriceList = {
  // USD per million tokens for chat models, by the provider's own names.
  prices: Record<string, ModelPrice>;
  // Models the list marks as something other than chat (embeddings, speech,
  // images, Responses-only), so model pickers can leave them out.
  notChat: string[];
};

// Turn the list into USD per million tokens, keeping models under their
// provider's own names (no "vendor/" routing prefixes). Anything malformed or
// implausible is left out rather than guessed.
export function parsePriceList(raw: unknown): PriceList {
  const prices: Record<string, ModelPrice> = {};
  const notChat: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { prices, notChat };
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (name.includes("/") || !value || typeof value !== "object") continue;
    const entry = value as Entry;
    if (typeof entry.mode === "string" && entry.mode !== "chat") {
      notChat.push(name);
      continue;
    }
    const input = perMillion(entry.input_cost_per_token);
    const output = perMillion(entry.output_cost_per_token);
    if (input === null || output === null) continue;
    if (input > MAX_PER_MILLION || output > MAX_PER_MILLION) continue;
    // Higher rates for the whole request past a prompt size, written as
    // input_cost_per_token_above_272k_tokens and its output partner.
    const tiers: ModelPrice["tiers"] = [];
    for (const key of Object.keys(entry)) {
      const m = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key);
      if (!m) continue;
      const tierIn = perMillion(entry[key]);
      const tierOut = perMillion(
        entry[`output_cost_per_token_above_${m[1]}k_tokens`],
      );
      if (tierIn === null || tierOut === null) continue;
      if (tierIn > MAX_PER_MILLION || tierOut > MAX_PER_MILLION) continue;
      tiers.push({
        above: Number(m[1]) * 1000,
        input: tierIn,
        output: tierOut,
      });
    }
    tiers.sort((a, b) => a.above - b.above);
    prices[name] = tiers.length ? { input, output, tiers } : { input, output };
  }
  return { prices, notChat };
}

export async function fetchPriceList(
  url: string,
  timeoutMs = 60_000,
): Promise<PriceList> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw Error(`The price list answered ${res.status}`);
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_BYTES) throw Error("The price list is too large");
  const text = await res.text();
  if (text.length > MAX_BYTES) throw Error("The price list is too large");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw Error("The price list is not valid JSON");
  }
  const list = parsePriceList(raw);
  if (!Object.keys(list.prices).length)
    throw Error("The price list has no usable prices");
  return list;
}
