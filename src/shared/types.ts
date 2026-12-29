// Types and defaults shared by the portal and the service. The API sends and
// receives these shapes as JSON.
import type { Decision } from "./triggers.ts";

export type Host = "GitHub" | "Azure DevOps";
export type ProviderKind = "Anthropic" | "OpenAI" | "OpenAI-compatible";

// An AI provider API key. The key itself never leaves the server; the browser
// sees only its last four characters.
export type Provider = {
  id: string;
  kind: ProviderKind;
  label: string;
  keyTail: string;
  baseUrl?: string; // OpenAI-compatible endpoints only
  addedAt: string;
  // Last "Test key" result; also run when a key is added or replaced.
  check?: { ok: boolean; at: string; detail: string };
  // Models this key can use, newest first, as the provider last listed them.
  // Synced when the key is added, tested or replaced, and every few hours.
  models?: string[];
  modelsAt?: string;
};

// A code host connection: one GitHub App, or one Azure DevOps organization.
export type Connection = {
  id: string;
  host: Host;
  name: string; // GitHub App slug, or Azure DevOps organization
  url: string; // where to manage it on the host
  addedAt: string;
  // Azure DevOps only: how DiffBadger signs in. Connections made before
  // service principals existed have none and use a PAT.
  credential?: "pat" | "servicePrincipal";
  // YYYY-MM-DD the admin gave for the client secret's expiry, if any.
  secretExpiresOn?: string;
};

export const REASONING_EFFORTS = ["low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export type ReviewOptions = {
  reasoningEffort?: ReasoningEffort | null;
  shadow?: boolean;
  diagram?: boolean;
  linkedItems?: boolean;
  rules?: string;
  fallback?: { providerId: string; model: string } | null;
};
export type Feedback = {
  source?: "comment"; // absent for explicit ratings, including older rows
  repoId: string;
  pr: number;
  id: string;
  title: string;
  path: string;
  verdict: "helpful" | "false-positive" | "intentional";
  actor: string;
  note: string;
  at: string;
  shadow: boolean;
};
export type Insights = {
  signals: {
    path: string;
    reason: string;
    stateReuse?: { write: number; comparison: number };
    assessment?: {
      policy: "fresh" | "cache" | "unknown" | "conflict";
      outcome: "blocked" | "permitted" | "inconclusive" | "reachable";
      guardLine?: number;
    };
  }[];
  testGap: boolean;
  imports?: [string, string][];
};
export type Repository = {
  options?: ReviewOptions;
  id: string;
  host: Host;
  connectionId: string;
  externalId: string; // the host's stable repository ID
  name: string; // owner/repo or org/project/repo
  url: string;
  enabled: boolean;
  // The repository's one reviewer.
  providerId: string;
  model: string;
  // Repo file whose contents are added to the built-in reviewer prompt. It is read
  // from each pull request's target branch, so a pull request can't rewrite its own instructions.
  instructionsPath: string;
  // Coding agent files read as background about the project, before the instructions file.
  contextPaths: string[];
  // Also read context files with the same names in folders the pull request changes.
  nestedContext: boolean;
  defaultBranch: string;
  // The settings in effect: from the settings file when it is in use,
  // otherwise the ones saved in DiffBadger.
  settings: Settings;
  // The repository's settings file as last read, once it has been read.
  settingsFile?: SettingsFile;
  // Webhook (GitHub) or service hook (Azure DevOps) deliveries from the host.
  hook: Hook;
  addedAt: string;
};

export type Hook = {
  status: "ok" | "failing" | "unknown";
  lastAt?: string; // last delivery received, or the last attempt when failing
  detail?: string; // why it is failing
};

// A file read from the repository's default branch, for the Reviewer tab.
export type RepoFile = { content: string; sha: string; updatedAt?: string };

export type Severity = "low" | "medium" | "high" | "critical";
export const SEVERITIES: Severity[] = ["low", "medium", "high", "critical"];

export type Settings = {
  // Triggers
  drafts: "wait" | "review";
  optInLabel: string; // empty reviews every pull request
  githubReviewApprover: string; // GitHub login, empty keeps ordinary label rules
  branches: string[]; // empty means every target branch
  rereviewOnPush: boolean;
  rereviewScope: "incremental" | "full";
  settleMinutes: number; // wait this long after a push for more commits; 0 reviews at once
  fullOnForcePush: boolean;
  commands: boolean; // @diffbadger comment commands
  // Skipping
  ignorePaths: string[];
  skipBots: boolean;
  bots: string[];
  largePr: { enabled: boolean; maxLines: number; action: "skip" | "summary" };
  skipLabel: string; // empty turns it off
  // Comments
  commentMode: "summary" | "inline" | "both";
  maxComments: number;
  minSeverity: Severity;
  suggestFixes: boolean;
};

// Common lockfiles and generated files. A new repository starts with only the
// patterns that match a file it has (server/defaults.ts).
export const DEFAULT_IGNORES = [
  "*.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "dist/**",
  "build/**",
  "*.min.js",
  "*.snap",
  "**/generated/**",
  "*.generated.*",
  "*.gen.ts",
  "*.gen.tsx",
  "*.min.css",
  "*.js.map",
  "*.pb.go",
  "*_pb2.py",
  "coverage/**",
  "**/node_modules/**",
];

export function defaultSettings(): Settings {
  return {
    drafts: "wait",
    optInLabel: "",
    githubReviewApprover: "",
    branches: [],
    rereviewOnPush: true,
    rereviewScope: "incremental",
    settleMinutes: 5,
    fullOnForcePush: true,
    commands: true,
    ignorePaths: [...DEFAULT_IGNORES],
    skipBots: true,
    bots: ["dependabot[bot]", "renovate[bot]"],
    largePr: { enabled: true, maxLines: 2000, action: "summary" },
    skipLabel: "",
    commentMode: "both",
    maxComments: 5,
    minSeverity: "medium",
    suggestFixes: false,
  };
}

// A repository can keep its review settings in this file on its default
// branch. While it is there and valid, it replaces the settings saved in
// DiffBadger, which come back if the file is removed or has errors.
export const SETTINGS_FILE = ".diffbadger.yml";

export type SettingsFile = {
  branch: string;
  readAt: string;
} & (
  | { status: "none" }
  | { status: "ok"; sha: string; settings: Settings }
  | { status: "invalid"; sha: string; error: string }
);

// What a setting left out of the settings file is: the recommended default,
// with no ignored files or bots, since only the file can say which apply.
export function fileBaseSettings(): Settings {
  return { ...defaultSettings(), ignorePaths: [], skipBots: false, bots: [] };
}

// The settings a file's values give, over fileBaseSettings. largePr may set
// only some of its fields.
export function settingsFromFile(
  values: Partial<Omit<Settings, "largePr">> & {
    largePr?: Partial<Settings["largePr"]>;
  },
): Settings {
  const base = fileBaseSettings();
  return {
    ...base,
    ...values,
    largePr: { ...base.largePr, ...values.largePr },
  };
}

export const DEFAULT_INSTRUCTIONS_PATH = "DIFFBADGER.md";
export const DEFAULT_CONTEXT_PATHS = ["AGENTS.md", "CLAUDE.md"];
// The name people mention in pull request comments.
export const BOT_HANDLE = "@diffbadger";

// A comment the reviewer posted.
export type Progress = {
  id: string;
  title: string;
  path: string;
  line: number;
  state: "fixed" | "carried" | "dismissed";
};
export type Coverage = {
  assessed: number;
  eligible: number;
  batches: number;
  partial: boolean;
  gaps: string[];
};
export type Usage = {
  cost?: number | null;
  model?: string;
  providerId?: string;
  inputTokens: number;
  outputTokens: number;
};

export type Finding = {
  applicable?: boolean;
  id?: string;
  state?: "new" | "existing" | "reopened";
  severity: Severity;
  title: string;
  body: string;
  fix?: string;
  path: string;
  line: number;
  // Where it went: an inline comment, or the summary when inline was off,
  // over the limit, or the line could not take a comment.
  posted: "inline" | "summary";
};

export type ReviewMetrics = {
  elapsedMs: number;
  settleMs: number;
  queueMs: number;
  hostMs: number;
  analysisMs: number;
  verificationMs: number;
  publishMs: number;
  calls: number;
  hits: number;
  misses: number;
};

export type Review = {
  metrics?: ReviewMetrics;
  effort?: ReasoningEffort | null;
  shadow?: boolean;
  question?: string;
  durationMs?: number;
  fallbackReason?: string;
  providerId?: string;
  insights?: Insights;
  coverage?: Coverage;
  progress?: Progress[];
  usage?: Usage[];
  id: string;
  repoId: string;
  model: string;
  pr: number;
  title: string;
  at: string;
  status: "done" | "failed" | "superseded";
  error?: string;
  scope: "full" | "incremental" | "summary";
  headSha: string;
  inputTokens: number;
  outputTokens: number;
  cost: number | null; // USD; null when the model has no known price
  findings: number;
  changed: string[]; // files reviewed
  comments: Finding[];
  summary: string;
  manual?: boolean; // started with Review now
  // The comments exactly as DiffBadger posted them (or, in shadow mode, would
  // have), in host Markdown. Not in the snapshot: read with
  // GET /api/reviews/:id/posted. Reviews from before this was kept have none.
  posted?: PostedComments;
};

export type PostedComments = {
  summary: string; // empty when no summary comment was posted
  inline: { path: string; line: number; body: string }[];
};

// Something that happened on a pull request and what DiffBadger did about it.
export type TriggerEvent = {
  id: string;
  repoId: string;
  at: string;
  pr: number;
  event: string; // what happened on the host, e.g. "Opened by octocat"
  outcome: "reviewed" | "waiting" | "skipped" | "queued" | "failed";
  detail: string; // what DiffBadger did and why
};

// One pull request as DiffBadger sees it now: its facts on the host, what an
// automatic trigger would get and why, and what already happened to it.
// From POST /api/pulls/check, which changes nothing.
export type PullCheck = {
  repoId: string;
  pr: number;
  url: string; // the pull request's page on its host
  title: string;
  state: "open" | "closed";
  draft: boolean;
  author: string;
  authorIsBot: boolean;
  targetBranch: string;
  labels: string[];
  headSha: string;
  // Changed lines after ignored files, counted as the worker counts them:
  // only new commits (and affected files) for an incremental re-review.
  // Null when the host could not list the changes.
  lines: number | null;
  scope: "full" | "incremental";
  verdict: Decision;
  // Things worth knowing that are not the verdict, such as a missing API key.
  // at, when set, is a time the portal shows relative to now.
  notes: { text: string; at?: string; warn?: boolean }[];
  events: TriggerEvent[]; // newest first
  // The latest review in the current publication mode, answers left out.
  lastReview: {
    id: string;
    at: string;
    status: Review["status"];
    error?: string;
    headSha: string;
    scope: Review["scope"];
    findings: number;
    partial: boolean;
  } | null;
  // The review job waiting or running for it.
  job: { kind: string; status: "queued" | "running"; runAfter: string } | null;
  shadow: boolean;
};

export type Suggestion = { value: string; detail?: string; color?: string };
export type RemoteKind =
  "branches" | "bots" | "paths" | "labels" | "ignore-defaults";

export type OpenPr = {
  pr: number;
  title: string;
  author: string;
  branch: string; // target branch
  draft?: boolean;
};

// A repository a connection can see, for the Add repository picker.
export type AvailableRepo = {
  connectionId: string;
  externalId: string;
  name: string;
  defaultBranch: string;
  added: boolean;
};

// A new repository starts on the newest model the key lists.
export function defaultModel(provider: Provider | undefined) {
  return provider?.models?.[0] ?? "";
}

// USD per million tokens at standard API rates. Some models charge a higher
// rate for the whole request once the prompt passes a size (tiers).
export type ModelPrice = {
  input: number;
  output: number;
  tiers?: { above: number; input: number; output: number }[];
};

// Prices pulled from the price list, keyed by model name. Empty until the
// first pull succeeds; costs are unknown until then, never zero.
export type Prices = { at: string | null; models: Record<string, ModelPrice> };

// A model's price, also under a dated snapshot name such as
// claude-haiku-4-5-20251001 when only the plain name is listed.
//
// Routers such as OpenRouter name models vendor/model (anthropic/claude-haiku-5.5,
// openai/gpt-6.2-sol:nitro) and the price list rarely carries those names, so a
// routed name that is not listed falls back to the vendor's own name: without
// the vendor prefix and any :variant suffix, then with dots in the version
// written as dashes (claude-haiku-5-5). A :free variant is never matched to a
// paid price; its cost stays unknown unless the list names it.
export function priceOf(
  prices: Record<string, ModelPrice>,
  model: string,
): ModelPrice | undefined {
  if (!model) return undefined;
  const listed = (name: string) =>
    prices[name] ?? prices[name.replace(/-\d{8}$|-\d{4}-\d{2}-\d{2}$/, "")];
  const direct = listed(model);
  if (direct || !model.includes("/") || model.endsWith(":free")) return direct;
  const own = model.slice(model.lastIndexOf("/") + 1).replace(/:[\w-]+$/, "");
  return listed(own) ?? listed(own.replace(/(\d)\.(?=\d)/g, "$1-"));
}

// Cost of one model request with this many prompt and answer tokens, or null
// when the price is unknown.
export function costOf(
  price: ModelPrice | undefined,
  input: number,
  output: number,
) {
  return reviewCost(price, [{ inputTokens: input, outputTokens: output }]);
}

// Long-context rates apply to each request independently.
export function reviewCost(price: ModelPrice | undefined, usage: Usage[]) {
  if (!price) return null;
  let total = 0;
  for (const { inputTokens, outputTokens } of usage) {
    let rate: Pick<ModelPrice, "input" | "output"> = price;
    for (const tier of price.tiers ?? [])
      if (inputTokens > tier.above) rate = tier;
    total += inputTokens * rate.input + outputTokens * rate.output;
  }
  return total / 1_000_000;
}

// How DiffBadger learns about pull request changes. With webhooks off it polls
// every pollSeconds, for an install the code hosts cannot reach.
type Delivery = { webhooks: boolean; pollSeconds: number };

// Everything the portal shows, in one response.
// A newer release than the running version, and its page on GitHub.
export type Update = { version: string; url: string };

export type Snapshot = {
  version: string;
  update: Update | null;
  feedback?: Feedback[];
  delivery: Delivery;
  // Prices of the models in use or on offer, from the price list.
  prices: Prices;
  providers: Provider[];
  connections: Connection[];
  repos: Repository[];
  reviews: Review[];
  events: TriggerEvent[];
};
