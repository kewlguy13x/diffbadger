// A fake AI provider serving the Anthropic Messages and OpenAI Chat Completions
// APIs. It "finds" a problem on every added line containing BUG(severity): title,
// so tests control exactly what the reviewer reports.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

type FakeModelRequest = {
  api: "anthropic" | "openai";
  model: string;
  system: string;
  user: string;
  structured: boolean;
  effort?: string;
};

export type FakeModel = {
  url: string; // Anthropic base URL; OpenAI base is url + "/v1"
  openaiUrl: string;
  keys: Set<string>;
  requests: FakeModelRequest[];
  // Next calls fail with this status (for retry and error tests); null clears.
  failNext(status: number | null, times?: number): void;
  // Answer OpenAI-compatible calls only in plain text (no response_format).
  plainTextOnly(on: boolean): void;
  // Where the fake price list is served, and ways to change or break it.
  pricesUrl: string;
  setPrices(list: Record<string, unknown>): void;
  failPrices(times: number): void;
  // Where the fake latest release is served, and its tag; null answers 404.
  updatesUrl: string;
  setRelease(tag: string | null): void;
  // Replace the Anthropic model list (newest first), as after a release.
  setAnthropicModels(ids: string[]): void;
  // The next Anthropic call ends with this stop reason and no answer.
  stopNext(reason: "refusal" | "max_tokens"): void;
  // Pause the next Anthropic response to exercise concurrent push handling.
  holdResponse(): { started: Promise<void>; release(): void };
  close(): Promise<void>;
};

const SEVERITIES = ["low", "medium", "high", "critical"];

// Findings for every "BUG(level): title" on an added line of the numbered diff.
function findingsFor(user: string) {
  const findings: Record<string, unknown>[] = [];
  let path = "";
  for (const line of user.split("\n")) {
    const file = line.match(/^## (\S+)/);
    if (file) path = file[1];
    const added = line.match(/^\s*(\d+) \+ (.*)$/);
    if (!added) continue;
    const bug = added[2].match(
      /BUG\((low|medium|high|critical)\):\s*(.+?)\s*(?:\*\/|-->)?$/,
    );
    if (bug && SEVERITIES.includes(bug[1]))
      findings.push({
        path,
        line: Number(added[1]),
        severity: bug[1],
        title: bug[2].split("FIX:")[0].trim(),
        body: `This line is marked as a bug: ${bug[2].split("FIX:")[0].trim()}.`,
        fix: added[2].includes("FIX:") ? added[2].split("FIX:")[1].trim() : "",
      });
  }
  return findings;
}

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export async function startFakeModel(): Promise<FakeModel> {
  const keys = new Set(["sk-test-anthropic-0001", "sk-test-openai-0002"]);
  const requests: FakeModelRequest[] = [];
  let failures: { status: number; times: number } | null = null;
  let plainOnly = false;
  let hold: (() => Promise<void>) | undefined;
  let stopNext: string | null = null;
  let priceFailures = 0;
  let priceList: Record<string, unknown> = {
    "claude-opus-5-5": {
      mode: "chat",
      input_cost_per_token: 4e-6,
      output_cost_per_token: 2e-5,
    },
    "claude-sonnet-5-5": {
      mode: "chat",
      input_cost_per_token: 2e-6,
      output_cost_per_token: 1e-5,
    },
    "claude-haiku-5-5": {
      mode: "chat",
      input_cost_per_token: 1e-7,
      output_cost_per_token: 5e-7,
      input_cost_per_token_above_100k_tokens: 5e-7,
      output_cost_per_token_above_100k_tokens: 2.5e-6,
    },
    "gpt-6.2-sol": {
      mode: "chat",
      input_cost_per_token: 2e-6,
      output_cost_per_token: 1e-5,
    },
    "gpt-6-luna": {
      mode: "chat",
      input_cost_per_token: 1e-7,
      output_cost_per_token: 5e-7,
    },
    "text-embedding-4": {
      mode: "embedding",
      input_cost_per_token: 1e-8,
      output_cost_per_token: 0,
    },
    "gpt-6-realtime": {
      mode: "realtime",
      input_cost_per_token: 4e-6,
      output_cost_per_token: 1.6e-5,
    },
  };
  let anthropicModels = [
    { id: "claude-opus-5-5", created_at: "2026-10-01T00:00:00Z" },
    { id: "claude-sonnet-5-5", created_at: "2026-09-01T00:00:00Z" },
    { id: "claude-haiku-5-5", created_at: "2026-08-01T00:00:00Z" },
  ];
  const openaiModels = [
    { id: "gpt-6-luna", created: 1_790_000_000, owned_by: "system" },
    { id: "text-embedding-4", created: 1_795_000_000, owned_by: "system" },
    { id: "gpt-6.2-sol", created: 1_796_000_000, owned_by: "system" },
    {
      id: "gpt-6.2-sol-2026-11-01",
      created: 1_796_000_000,
      owned_by: "system",
    },
    { id: "gpt-6-realtime", created: 1_791_000_000, owned_by: "system" },
  ];

  let release: string | null = "v0.0.1";
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? "").split("?")[0];
    // A public price list in LiteLLM's format, USD per token; no key needed.
    if (req.method === "GET" && path === "/prices.json") {
      if (priceFailures > 0) {
        priceFailures--;
        return send(503, { error: "simulated failure" });
      }
      return send(200, priceList);
    }
    // GitHub's answer for a repository's latest release.
    if (req.method === "GET" && path === "/releases/latest")
      return release
        ? send(200, { tag_name: release })
        : send(404, { message: "Not Found" });
    // Anthropic sends x-api-key; OpenAI and compatible servers send a bearer token.
    const key = req.headers["x-api-key"]
      ? String(req.headers["x-api-key"])
      : String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!keys.has(key))
      return send(401, { error: { message: "invalid x-api-key" } });
    if (failures && failures.times > 0) {
      failures.times--;
      return send(failures.status, { error: { message: "simulated failure" } });
    }
    if (req.method === "GET" && path === "/v1/models") {
      const query = new URL(req.url ?? "", "http://x").searchParams;
      if (req.headers["x-api-key"]) {
        // Anthropic: newest first, paged by after_id (pages of two here).
        const all = anthropicModels;
        const after = query.get("after_id");
        const start = after ? all.findIndex((m) => m.id === after) + 1 : 0;
        const page = all.slice(start, start + 2);
        return send(200, {
          data: page.map((m) => ({ type: "model", ...m })),
          has_more: start + 2 < all.length,
          first_id: page[0]?.id ?? null,
          last_id: page.at(-1)?.id ?? null,
        });
      }
      // OpenAI: everything the key can use, in no particular order.
      return send(200, { object: "list", data: openaiModels });
    }
    const body = await readJson(req);
    if (req.method === "POST" && path === "/v1/messages") {
      // Like the real API: current models refuse a forced tool call.
      const forced = body.tool_choice?.type;
      if (forced === "tool" || forced === "any")
        return send(400, {
          error: {
            message:
              'tool_choice: type "tool" and "any" are not supported for this model.',
          },
        });
      if (body.output_config?.format?.type !== "json_schema")
        return send(400, {
          error: { message: "expected output_config.format" },
        });
      const user = String(body.messages?.[0]?.content ?? "");
      requests.push({
        api: "anthropic",
        ...(body.output_config.effort && { effort: body.output_config.effort }),
        model: body.model,
        system: String(body.system ?? ""),
        user,
        structured: true,
      });
      const findings = findingsFor(user);
      const wait = hold;
      hold = undefined;
      await wait?.();
      const stop = stopNext;
      stopNext = null;
      if (stop)
        return send(200, {
          content: [{ type: "thinking", thinking: "", signature: "sig" }],
          stop_reason: stop,
          usage: { input_tokens: 10, output_tokens: 10 },
        });
      return send(200, {
        content: [
          { type: "thinking", thinking: "", signature: "sig" },
          {
            type: "text",
            text: JSON.stringify({
              summary: `Reviewed ${findings.length ? "and found problems" : "with no problems"}.`,
              findings,
            }),
          },
        ],
        stop_reason: "end_turn",
        usage: {
          input_tokens: Math.ceil(
            (user.length + String(body.system ?? "").length) / 4,
          ),
          output_tokens: 50 + findings.length * 40,
          cache_read_input_tokens: 0,
        },
      });
    }
    if (req.method === "POST" && path === "/v1/chat/completions") {
      const system = String(body.messages?.[0]?.content ?? "");
      const user = String(body.messages?.[1]?.content ?? "");
      const structured = !!body.response_format;
      if (structured && plainOnly)
        return send(400, {
          error: { message: "response_format is not supported" },
        });
      requests.push({
        api: "openai",
        model: body.model,
        system,
        user,
        structured,
      });
      const findings = findingsFor(user);
      const answer = JSON.stringify({
        summary: "Reviewed the change.",
        findings,
      });
      return send(200, {
        choices: [
          {
            message: {
              role: "assistant",
              content: structured
                ? answer
                : "Here is the review:\n```json\n" + answer + "\n```",
            },
          },
        ],
        usage: {
          prompt_tokens: Math.ceil((system.length + user.length) / 4),
          completion_tokens: 60 + findings.length * 40,
        },
      });
    }
    send(404, { error: { message: "not found" } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    openaiUrl: url + "/v1",
    keys,
    requests,
    failNext(status, times = 1) {
      failures = status === null ? null : { status, times };
    },
    plainTextOnly(on) {
      plainOnly = on;
    },
    stopNext(reason) {
      stopNext = reason;
    },
    updatesUrl: url + "/releases/latest",
    setRelease(tag) {
      release = tag;
    },
    pricesUrl: url + "/prices.json",
    setPrices(list) {
      priceList = list;
    },
    failPrices(times) {
      priceFailures = times;
    },
    setAnthropicModels(ids) {
      anthropicModels = ids.map((id, i) => ({
        id,
        created_at: new Date(
          Date.UTC(2026, 11, 1) - i * 86_400_000,
        ).toISOString(),
      }));
    },
    holdResponse() {
      let start!: () => void, release!: () => void;
      const started = new Promise<void>((resolve) => {
        start = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      hold = () => {
        start();
        return gate;
      };
      return { started, release };
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
