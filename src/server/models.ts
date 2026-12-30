// Model clients: Anthropic Messages, OpenAI Chat Completions and any
// OpenAI-compatible endpoint. Each analysis or verification call returns the
// structured review below; usage comes back from the provider's own counts.
import type {
  ProviderKind,
  ReasoningEffort,
  Severity,
  Usage,
} from "../shared/types.ts";
import { SEVERITIES } from "../shared/types.ts";
import type { CheckKind } from "./reviewChecks.ts";

export type ModelRoute = {
  kind: ProviderKind;
  key: string;
  baseUrl?: string; // OpenAI-compatible only
  reasoningEffort?: ReasoningEffort;
};

export type Urls = { anthropicUrl: string; openaiUrl: string };

export type RawFinding = {
  agreed?: boolean;
  path: string;
  line: number;
  severity: Severity;
  title: string;
  body: string;
  fix: string; // empty when there is no clear fix
};

export type StateCheck = {
  path: string;
  comparison: number;
  outcome: "reachable" | "blocked" | "inconclusive";
  guardLine: number;
  guard: string;
};

export type ModelAnswer = {
  stateChecks?: StateCheck[];
  summary: string;
  findings: RawFinding[];
  malformed?: boolean;
  inputTokens: number;
  outputTokens: number;
};

export class ModelError extends Error {
  status: number;
  retryable: boolean;
  malformed: boolean;
  constructor(
    message: string,
    status: number,
    retryable: boolean,
    malformed = false,
  ) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.malformed = malformed;
  }
}

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "findings"],
  properties: {
    summary: {
      type: "string",
      description:
        "Two or three sentences on what the change does and its overall risk. Plain text.",
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "severity", "title", "body", "fix"],
        properties: {
          path: {
            type: "string",
            description: "File path exactly as shown in the diff",
          },
          line: {
            type: "integer",
            description:
              "Line number on the new side, as shown in the left column",
          },
          severity: { type: "string", enum: SEVERITIES },
          title: {
            type: "string",
            description: "Short title, under 80 characters",
          },
          body: {
            type: "string",
            description:
              "What breaks, with the input or state that triggers it. Markdown.",
          },
          fix: {
            type: "string",
            description:
              "Replacement code when the fix is clear, otherwise an empty string",
          },
        },
      },
    },
  },
} as const;

const STATE_SCHEMA = {
  ...REVIEW_SCHEMA,
  required: [...REVIEW_SCHEMA.required, "stateChecks"],
  properties: {
    ...REVIEW_SCHEMA.properties,
    stateChecks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "comparison", "outcome", "guardLine", "guard"],
        properties: {
          path: { type: "string" },
          comparison: { type: "integer" },
          outcome: {
            type: "string",
            enum: ["reachable", "blocked", "inconclusive"],
          },
          guardLine: { type: "integer" },
          guard: { type: "string" },
        },
      },
    },
  },
};

// Give each relevant question a required answer before the general review.
// Keep the usual wire format for other diffs, questions and verification.
function reviewSchema(checkState: boolean, checks: CheckKind[]) {
  const base = checkState ? STATE_SCHEMA : REVIEW_SCHEMA;
  if (!checks.length) return base;
  const section = {
    type: "object",
    additionalProperties: false,
    required: ["evidence", "findings"],
    properties: {
      evidence: {
        type: "string",
        description:
          "Briefly cite the failing case, blocking guard or missing evidence at the listed sites.",
      },
      findings: REVIEW_SCHEMA.properties.findings,
    },
  };
  return {
    ...base,
    required: [...checks, ...base.required],
    properties: {
      ...Object.fromEntries(checks.map((kind) => [kind, section])),
      ...base.properties,
    },
  };
}

const base = (route: ModelRoute, urls: Urls) =>
  (route.kind === "Anthropic"
    ? urls.anthropicUrl
    : route.kind === "OpenAI"
      ? urls.openaiUrl
      : (route.baseUrl ?? "")
  ).replace(/\/+$/, "");

function headers(route: ModelRoute): Record<string, string> {
  return route.kind === "Anthropic"
    ? {
        "x-api-key": route.key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      }
    : {
        authorization: `Bearer ${route.key}`,
        "content-type": "application/json",
      };
}

// A readable error that never includes the key or the request.
async function failure(res: Response): Promise<ModelError> {
  let detail = "";
  try {
    const body = (await res.json()) as {
      error?: { message?: string } | string;
    };
    detail =
      typeof body.error === "string" ? body.error : (body.error?.message ?? "");
  } catch {
    // Not JSON; the status says enough.
  }
  detail = detail.slice(0, 200);
  if (res.status === 401 || res.status === 403)
    return new ModelError(
      "The provider rejected the API key",
      res.status,
      false,
    );
  if (res.status === 404)
    return new ModelError(
      `Model or endpoint not found${detail ? ": " + detail : ""}`,
      404,
      false,
    );
  if (res.status === 429)
    return new ModelError("The provider is rate limiting requests", 429, true);
  if (res.status >= 500)
    return new ModelError(
      `The provider had an error (${res.status})`,
      res.status,
      true,
    );
  return new ModelError(
    `The provider refused the request (${res.status})${detail ? ": " + detail : ""}`,
    res.status,
    false,
  );
}

async function send(url: string, init: RequestInit, timeoutMs: number) {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof Error && e.name === "TimeoutError";
    throw new ModelError(
      timeout
        ? "The provider did not answer in time"
        : "Could not reach the provider",
      0,
      true,
    );
  }
}

// Dated snapshot names (gpt-x-2026-11-01) repeat a model already listed.
const DATED = /-\d{4}-\d{2}-\d{2}$|-\d{8}$/;

// The models this key can use, newest first. Anthropic pages its list; OpenAI
// and compatible servers send it whole. OpenAI also lists embeddings, speech,
// images and dated snapshots; notChat names the models the price list marks
// as something other than chat, which are left out with the snapshots.
export async function listModels(
  route: ModelRoute,
  urls: Urls,
  notChat: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  if (route.kind === "OpenAI-compatible" && !route.baseUrl)
    throw new ModelError("An OpenAI-compatible key needs a base URL", 0, false);
  if (route.kind === "Anthropic") {
    const found: { id: string; at: string }[] = [];
    let after = "";
    for (let page = 0; page < 20; page++) {
      const url = `${base(route, urls)}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`;
      const res = await send(url, { headers: headers(route) }, 20_000);
      if (!res.ok) throw await failure(res);
      const body = (await res.json()) as {
        data?: { id?: unknown; created_at?: unknown }[];
        has_more?: boolean;
        last_id?: string;
      };
      for (const m of body.data ?? [])
        if (typeof m.id === "string")
          found.push({ id: m.id, at: String(m.created_at ?? "") });
      if (!body.has_more || !body.last_id) break;
      after = body.last_id;
    }
    return unique(
      found.sort((a, b) => b.at.localeCompare(a.at)).map((m) => m.id),
    );
  }
  const res = await send(
    `${base(route, urls)}/models`,
    { headers: headers(route) },
    20_000,
  );
  if (!res.ok) throw await failure(res);
  const body = (await res.json()) as {
    data?: { id?: unknown; created?: unknown }[];
  };
  const models = (body.data ?? [])
    .filter(
      (m): m is { id: string; created?: unknown } => typeof m.id === "string",
    )
    .sort((a, b) => Number(b.created ?? 0) - Number(a.created ?? 0))
    .map((m) => m.id);
  return unique(
    route.kind === "OpenAI"
      ? models.filter((id) => !notChat.has(id) && !DATED.test(id))
      : models,
  );
}

const unique = (ids: string[]) => [...new Set(ids)].slice(0, 200);

// List models to prove the key works, and keep the list for the model picker.
export async function testRoute(
  route: ModelRoute,
  urls: Urls,
  notChat?: ReadonlySet<string>,
): Promise<{ detail: string; models: string[] }> {
  const models = await listModels(route, urls, notChat);
  const count = models.length;
  return {
    detail: count
      ? `${count} model${count === 1 ? "" : "s"} available`
      : "Endpoint answered",
    models,
  };
}

// Accept only answers with the expected shape; drop malformed findings.
export function cleanAnswer(
  raw: unknown,
  checks: CheckKind[] = [],
): {
  stateChecks?: StateCheck[];
  summary: string;
  findings: RawFinding[];
  malformed?: boolean;
} {
  const value = raw as Partial<
    Record<CheckKind, { evidence?: unknown; findings?: unknown }>
  > & {
    summary?: unknown;
    findings?: unknown;
    stateChecks?: unknown;
  };
  if (!value || typeof value !== "object" || !Array.isArray(value.findings))
    throw new ModelError("The model's answer was not a review", 0, true, true);
  // Only solicit these sections during discovery. A verifier cannot confirm
  // a proposal through them. Discard evidence before storing or posting.
  const proposals = value.findings.slice();
  let incomplete = false;
  for (const kind of checks) {
    const section = value[kind];
    if (
      typeof section?.evidence !== "string" ||
      !section.evidence.trim() ||
      !Array.isArray(section.findings)
    ) {
      incomplete = true;
      continue;
    }
    for (const finding of section.findings) proposals.push(finding);
  }
  const findings = proposals.flatMap((f): RawFinding[] => {
    if (!f || typeof f !== "object") return [];
    const x = f as Record<string, unknown>;
    const line = Number(x.line);
    if (
      typeof x.path !== "string" ||
      !Number.isInteger(line) ||
      line < 1 ||
      !SEVERITIES.includes(x.severity as Severity) ||
      typeof x.title !== "string" ||
      typeof x.body !== "string"
    )
      return [];
    return [
      {
        path: x.path.replace(/^\/+/, ""),
        line,
        severity: x.severity as Severity,
        title: x.title.slice(0, 200),
        body: x.body.slice(0, 4000),
        fix: typeof x.fix === "string" ? x.fix.slice(0, 4000) : "",
      },
    ];
  });
  const stateChecks = Array.isArray(value.stateChecks)
    ? value.stateChecks
        .slice(0, 30)
        .filter(
          (v): v is StateCheck =>
            v &&
            typeof v.path === "string" &&
            Number.isSafeInteger(v.comparison) &&
            ["reachable", "blocked", "inconclusive"].includes(v.outcome) &&
            Number.isSafeInteger(v.guardLine) &&
            typeof v.guard === "string",
        )
    : undefined;
  return {
    ...(stateChecks ? { stateChecks } : {}),
    summary:
      typeof value.summary === "string" ? value.summary.slice(0, 2000) : "",
    findings,
    ...(incomplete || findings.length !== proposals.length
      ? { malformed: true }
      : {}),
  };
}

// Structured answers are plain JSON, and their Markdown bodies may contain
// code fences, so try the whole text first. Endpoints without structured
// output may wrap the object in a fence or in prose.
function parseLoose(text: string): unknown {
  const candidates = [
    text,
    text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1],
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  ];
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next shape.
    }
  }
  throw new ModelError("The model's answer was not valid JSON", 0, true, true);
}

async function responseBody(res: Response) {
  try {
    const data = await res.json();
    if (data && typeof data === "object") return data;
  } catch {
    // The provider returned a broken envelope, before structured output parsing.
  }
  throw new ModelError("Malformed model response", 0, true, true);
}

export async function review(
  route: ModelRoute,
  urls: Urls,
  model: string,
  system: string,
  user: string,
  timeoutMs = 300_000,
  meter?: (usage: Usage) => void,
  beforeCall?: () => void,
  checkState = false,
  checks: CheckKind[] = [],
): Promise<ModelAnswer> {
  const schema = reviewSchema(checkState, checks);
  beforeCall?.();
  if (route.kind === "Anthropic") {
    const res = await send(
      `${base(route, urls)}/v1/messages`,
      {
        method: "POST",
        headers: headers(route),
        body: JSON.stringify({
          model,
          // Current models think before answering, and thinking counts toward
          // max_tokens, so leave room for it as well as the review.
          max_tokens: 16000,
          system,
          messages: [{ role: "user", content: user }],
          // Structured output rather than a forced tool call: current models
          // reject tool_choice "tool" with a 400.
          output_config: {
            effort: route.reasoningEffort,
            format: { type: "json_schema", schema },
          },
        }),
      },
      timeoutMs,
    );
    if (!res.ok) throw await failure(res);
    const body = (await responseBody(res)) as {
      content?: { type: string; text?: string }[];
      stop_reason?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };
    const usage = body.usage ?? {};
    const counts = {
      inputTokens:
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
    };
    meter?.(counts);
    if (body.stop_reason === "refusal")
      throw new ModelError(
        "The model declined to review this change",
        0,
        false,
      );
    if (body.stop_reason === "max_tokens")
      throw new ModelError(
        "The model ran out of room before finishing the review",
        0,
        false,
      );
    // Thinking blocks come first; the review is the JSON in the text blocks.
    const text = (body.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      throw new ModelError(
        "The model's answer was not valid JSON",
        0,
        true,
        true,
      );
    }
    return { ...cleanAnswer(answer, checks), ...counts };
  }

  // OpenAI and compatible endpoints: JSON schema output, falling back to plain
  // JSON in text when a compatible server does not support response_format.
  const url = `${base(route, urls)}/chat/completions`;
  const effort = route.reasoningEffort;
  const reasoning = !effort
    ? {}
    : new URL(url).hostname === "openrouter.ai"
      ? { reasoning: { effort } }
      : { reasoning_effort: effort };
  const messages = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  const call = (structured: boolean) =>
    send(
      url,
      {
        method: "POST",
        headers: headers(route),
        body: JSON.stringify({
          model,
          ...reasoning,
          messages: structured
            ? messages
            : [
                {
                  role: "system",
                  content: `${system}\n\nAnswer with only a JSON object matching this schema:\n${JSON.stringify(schema)}`,
                },
                messages[1],
              ],
          ...(structured
            ? {
                response_format: {
                  type: "json_schema",
                  json_schema: {
                    name: "review",
                    schema,
                    strict: true,
                  },
                },
              }
            : {}),
        }),
      },
      timeoutMs,
    );
  let res = await call(true);
  if (res.status === 400 && route.kind === "OpenAI-compatible") {
    beforeCall?.();
    res = await call(false);
  }
  if (!res.ok) throw await failure(res);
  const body = (await responseBody(res)) as {
    choices?: {
      finish_reason?: string;
      message?: { content?: string; refusal?: string };
    }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const counts = {
    inputTokens: body.usage?.prompt_tokens ?? 0,
    outputTokens: body.usage?.completion_tokens ?? 0,
  };
  meter?.(counts);
  if (body.choices?.[0]?.finish_reason === "length")
    throw new ModelError(
      "The model ran out of room before finishing the review",
      0,
      false,
    );
  const message = body.choices?.[0]?.message;
  if (message?.refusal || body.choices?.[0]?.finish_reason === "content_filter")
    throw new ModelError("The model refused to review", 0, false);
  return {
    ...cleanAnswer(parseLoose(message?.content ?? ""), checks),
    ...counts,
  };
}
