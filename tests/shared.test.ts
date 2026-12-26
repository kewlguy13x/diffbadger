import assert from "node:assert/strict";
import test from "node:test";
import {
  builtInPrompt,
  importsOf,
  joinPath,
  resolveSources,
  sourceBlocks,
  type Files,
} from "../src/shared/prompt.ts";
import {
  branchMatches,
  decide,
  isBot,
  parseCommand,
  triggerSummary,
  type PrFacts,
} from "../src/shared/triggers.ts";
import {
  costOf,
  defaultSettings,
  priceOf,
  type ModelPrice,
  type Repository,
  type Settings,
} from "../src/shared/types.ts";

type Config = Pick<Repository, "host" | "enabled" | "settings">;
const repo = (over: Partial<Settings> = {}, enabled = true): Config => ({
  host: "GitHub",
  enabled,
  settings: { ...defaultSettings(), ...over },
});
const pr = (over: Partial<PrFacts> = {}): PrFacts => ({
  branch: "main",
  author: "octocat",
  labels: [],
  draft: false,
  lines: 40,
  ...over,
});

// ---------- decide ----------

test("decide skips everything when the repository is off", () => {
  const d = decide(repo({}, false), pr());
  assert.deepEqual([d.outcome, d.tab], ["skip", null]);
  assert.match(d.reason, /Reviews are off/);
});

test("decide waits on drafts or reviews them, per settings", () => {
  const waiting = decide(repo({ drafts: "wait" }), pr({ draft: true }));
  assert.deepEqual([waiting.outcome, waiting.tab], ["wait", "Triggers"]);
  assert.equal(
    decide(repo({ drafts: "review" }), pr({ draft: true })).outcome,
    "review",
  );
});

test("decide filters target branches with wildcards", () => {
  const r = repo({ branches: ["main", "release/*"] });
  assert.equal(decide(r, pr({ branch: "main" })).outcome, "review");
  assert.equal(decide(r, pr({ branch: "release/1.2" })).outcome, "review");
  const off = decide(r, pr({ branch: "develop" }));
  assert.deepEqual([off.outcome, off.tab], ["skip", "Triggers"]);
  assert.match(off.reason, /develop isn't in the branch list/);
  assert.match(decide(r, pr({ branch: "" })).reason, /\(none\)/);
  // No branch list means every branch.
  assert.equal(
    decide(repo({ branches: [] }), pr({ branch: "anything" })).outcome,
    "review",
  );
});

test("branchMatches treats only * as special", () => {
  assert.equal(branchMatches("release/*", "release/1.2"), true);
  assert.equal(branchMatches("release/*", "release"), false);
  assert.equal(branchMatches("v1.0", "v1x0"), false);
  assert.equal(branchMatches("feat+(x)", "feat+(x)"), true);
  assert.equal(branchMatches("*", "anything/at/all"), true);
  assert.equal(branchMatches("main", "main2"), false);
});

test("decide skips bots by host flag, list or [bot] suffix only when enabled", () => {
  const r = repo({ skipBots: true, bots: ["ci-helper"] });
  for (const facts of [
    pr({ author: "someone", authorIsBot: true }),
    pr({ author: "ci-helper" }),
    pr({ author: "dependabot[bot]" }),
    pr({ author: "unlisted[bot]" }),
  ]) {
    const d = decide(r, facts);
    assert.deepEqual([d.outcome, d.tab], ["skip", "Skipping"], facts.author);
    assert.match(d.reason, /is a bot/);
  }
  assert.equal(decide(r, pr({ author: "human" })).outcome, "review");
  assert.equal(
    decide(repo({ skipBots: false }), pr({ author: "dependabot[bot]" }))
      .outcome,
    "review",
  );
  assert.equal(isBot(r, { author: "ci-helper" }), true);
  assert.equal(isBot(r, { author: "human", authorIsBot: false }), false);
});

test("decide honors skip and opt-in labels case-insensitively", () => {
  const skip = decide(
    repo({ skipLabel: "no-review" }),
    pr({ labels: ["No-Review"] }),
  );
  assert.deepEqual([skip.outcome, skip.tab], ["skip", "Skipping"]);
  assert.match(skip.reason, /skip label no-review/);
  assert.equal(
    decide(repo({ skipLabel: "" }), pr({ labels: ["no-review"] })).outcome,
    "review",
  );

  const optIn = repo({ optInLabel: "AI-Review" });
  const missing = decide(optIn, pr({ labels: ["bug"] }));
  assert.deepEqual([missing.outcome, missing.tab], ["skip", "Triggers"]);
  assert.match(missing.reason, /opt-in label AI-Review/);
  assert.equal(decide(optIn, pr({ labels: ["ai-review"] })).outcome, "review");
  // The skip label wins over the opt-in label.
  const both = repo({ optInLabel: "ai-review", skipLabel: "no-review" });
  assert.match(
    decide(both, pr({ labels: ["ai-review", "no-review"] })).reason,
    /skip label/,
  );
});

test("a GitHub approver bypasses only the opt-in label, and must label other PRs", () => {
  const r = repo({
    optInLabel: "Review",
    githubReviewApprover: "OctoCat",
    skipLabel: "skip",
    branches: ["main"],
  });
  assert.equal(decide(r, pr()).outcome, "review");
  assert.equal(decide(r, pr({ draft: true })).outcome, "wait");
  assert.equal(decide(r, pr({ labels: ["skip"] })).outcome, "skip");
  assert.equal(decide(r, pr({ branch: "dev" })).outcome, "skip");
  assert.match(triggerSummary(r), /@OctoCat must add the Review label/);
  const other = pr({ author: "octocat2", labels: ["review"] });
  assert.equal(decide(r, other).outcome, "skip");
  assert.equal(decide(r, { ...other, optInLabelActor: "dev" }).outcome, "skip");
  assert.equal(
    decide(r, { ...other, optInLabelActor: "octocat" }).outcome,
    "review",
  );
  assert.equal(
    decide(r, { ...other, labels: [], optInLabelActor: "octocat" }).outcome,
    "skip",
  );
  assert.equal(
    decide(repo({ githubReviewApprover: "octocat" }), other).outcome,
    "skip",
  );
  const azure = { ...r, host: "Azure DevOps" as const };
  assert.equal(decide(azure, pr()).outcome, "skip");
  assert.equal(decide(azure, other).outcome, "review");
});

test("decide sends large pull requests to a summary or skips them", () => {
  const summary = decide(
    repo({ largePr: { enabled: true, maxLines: 1000, action: "summary" } }),
    pr({ lines: 1500 }),
  );
  assert.deepEqual([summary.outcome, summary.tab], ["summary", "Skipping"]);
  assert.match(
    summary.reason,
    /1,500 changed lines is over the 1,000 line limit, so it gets a summary only/,
  );
  const skip = decide(
    repo({ largePr: { enabled: true, maxLines: 1000, action: "skip" } }),
    pr({ lines: 1001 }),
  );
  assert.equal(skip.outcome, "skip");
  assert.equal(
    decide(
      repo({ largePr: { enabled: true, maxLines: 1000, action: "skip" } }),
      pr({ lines: 1000 }),
    ).outcome,
    "review",
  );
  assert.equal(
    decide(
      repo({ largePr: { enabled: false, maxLines: 10, action: "skip" } }),
      pr({ lines: 5000 }),
    ).outcome,
    "review",
  );
});

test("decide applies the first matching check", () => {
  const r = repo({ branches: ["main"], skipBots: true, drafts: "wait" });
  // Wrong branch beats bot, bot beats draft, draft beats large.
  assert.equal(
    decide(r, pr({ branch: "dev", author: "x[bot]", draft: true })).tab,
    "Triggers",
  );
  assert.match(decide(r, pr({ author: "x[bot]", draft: true })).reason, /bot/);
  assert.equal(
    decide(r, pr({ draft: true, lines: 1_000_000 })).outcome,
    "wait",
  );
});

// ---------- parseCommand ----------

test("parseCommand reads commands at the start or mid-sentence, in any case", () => {
  assert.equal(parseCommand("@diffbadger review"), "review");
  assert.equal(parseCommand("Thanks! @diffbadger review please"), "review");
  assert.equal(parseCommand("@DiffBadger REVIEW"), "review");
  assert.equal(parseCommand("ok\n@diffbadger full review"), "full review");
  assert.equal(parseCommand("@diffbadger   pause"), "pause");
  assert.equal(parseCommand("@diffbadger resume."), "resume");
});

test("parseCommand ignores text that is not a command", () => {
  for (const text of [
    "",
    "please review this",
    "@diffbadger",
    "@diffbadger please review",
    "@diffbadger reviewing now",
    "@diffbadger full",
    "@diffbadgerbot review",
    "mail@diffbadger review",
    "`@diffbadger review`",
    "@someone-else review",
  ])
    assert.equal(parseCommand(text), null, text);
});

// ---------- prompt sources ----------

const doc = (content: string) => ({ content, sha: "sha-" + content.length });
const config = (
  over: Partial<
    Pick<Repository, "contextPaths" | "instructionsPath" | "nestedContext">
  > = {},
) => ({
  contextPaths: ["AGENTS.md", "CLAUDE.md"],
  instructionsPath: "DIFFBADGER.md",
  nestedContext: false,
  ...over,
});

test("resolveSources reads context files then instructions, marking missing ones", () => {
  const files: Files = {
    "AGENTS.md": doc("Use tabs."),
    "DIFFBADGER.md": doc("Focus on security.\n"),
  };
  const sources = resolveSources(config(), files);
  assert.deepEqual(
    sources.map((s) => [s.path, s.role, s.status, s.text]),
    [
      ["AGENTS.md", "context", "found", "Use tabs."],
      ["CLAUDE.md", "context", "missing", ""],
      ["DIFFBADGER.md", "instructions", "found", "Focus on security."],
    ],
  );
  assert.equal(sources[0].file, files["AGENTS.md"]);
  assert.deepEqual(sourceBlocks(sources), [
    '<project_context path="AGENTS.md">\nUse tabs.\n</project_context>',
    '<review_instructions path="DIFFBADGER.md">\nFocus on security.\n</review_instructions>',
  ]);
});

test("resolveSources does not list the instructions file twice", () => {
  const sources = resolveSources(
    config({ contextPaths: ["AGENTS.md", "DIFFBADGER.md"] }),
    {
      "DIFFBADGER.md": doc("Rules"),
    },
  );
  assert.deepEqual(
    sources.map((s) => [s.path, s.role]),
    [
      ["AGENTS.md", "context"],
      ["DIFFBADGER.md", "instructions"],
    ],
  );
});

test("resolveSources inlines @imports relative to the importing file", () => {
  const files: Files = {
    "AGENTS.md": doc(
      "Intro\n@docs/style.md\n  @./docs/../docs/testing.md  \n@missing.md\nOutro",
    ),
    "docs/style.md": doc("Style rules"),
    "docs/testing.md": doc("Testing rules"),
    "DIFFBADGER.md": doc("@guide/extra.md"),
    "guide/extra.md": doc("Extra"),
  };
  const [agents, , instructions] = resolveSources(config(), files);
  // A missing import stays as written.
  assert.equal(
    agents.text,
    "Intro\nStyle rules\nTesting rules\n@missing.md\nOutro",
  );
  assert.deepEqual(agents.imports, []);
  assert.equal(instructions.text, "Extra");
  assert.equal(joinPath("docs/", "../a.md"), "a.md");
  assert.equal(joinPath("docs/", "/root.md"), "root.md");
  assert.deepEqual(
    importsOf("docs/AGENTS.md", "x\n@./a.md\n@/b.md\nnot @c.md"),
    ["docs/a.md", "b.md"],
  );
});

test("resolveSources includes each file once and marks pure duplicates", () => {
  const files: Files = {
    // CLAUDE.md that only imports AGENTS.md, as many repositories do.
    "CLAUDE.md": doc("@AGENTS.md"),
    "AGENTS.md": doc("Shared\n@docs/common.md"),
    "docs/common.md": doc("Common"),
    "DIFFBADGER.md": doc("Review\n@docs/common.md"),
  };
  const sources = resolveSources(config(), files);
  const by = Object.fromEntries(sources.map((s) => [s.path, s]));
  assert.equal(by["AGENTS.md"].text, "Shared\nCommon");
  assert.equal(by["CLAUDE.md"].status, "duplicate");
  assert.equal(by["CLAUDE.md"].text, "");
  assert.deepEqual(by["CLAUDE.md"].imports, ["AGENTS.md"]);
  assert.equal(by["DIFFBADGER.md"].text, "Review");
  assert.deepEqual(by["DIFFBADGER.md"].imports, ["docs/common.md"]);
  assert.equal(sourceBlocks(sources).length, 2);
});

test("resolveSources adds nested context files for changed folders, deepest last", () => {
  const files: Files = {
    "AGENTS.md": doc("Root"),
    "src/AGENTS.md": doc("Src"),
    "src/core/AGENTS.md": doc("Core"),
    "src/core/deep/AGENTS.md": doc("Deeper than the change"),
    "web/AGENTS.md": doc("Web"),
    "src/CLAUDE.md": doc("Src claude"),
  };
  const repoConfig = config({ nestedContext: true });
  const sources = resolveSources(repoConfig, files, [
    "src/core/a.ts",
    "README.md",
  ]);
  assert.deepEqual(
    sources.map((s) => [s.path, s.scope]),
    [
      ["AGENTS.md", undefined],
      ["CLAUDE.md", undefined],
      ["src/AGENTS.md", "src/"],
      ["src/CLAUDE.md", "src/"],
      ["src/core/AGENTS.md", "src/core/"],
      ["DIFFBADGER.md", undefined],
    ],
  );
  const blocks = sourceBlocks(sources);
  assert.equal(
    blocks[1],
    '<project_context path="src/AGENTS.md" applies_to="src/">\nSrc\n</project_context>',
  );
  assert.match(
    blocks[3],
    /path="src\/core\/AGENTS\.md" applies_to="src\/core\/"/,
  );

  // Off, or without a list of changed files, only root files are read.
  assert.equal(resolveSources(config(), files, ["src/core/a.ts"]).length, 3);
  assert.equal(resolveSources(repoConfig, files).length, 3);
});

test("builtInPrompt reflects the comment settings", () => {
  const base = defaultSettings();
  const text = builtInPrompt({
    ...base,
    minSeverity: "high",
    maxComments: 1,
    commentMode: "summary",
    suggestFixes: false,
  });
  assert.match(text, /below high/);
  assert.match(text, /one summary comment/);
  assert.doesNotMatch(text, /at most/);
  assert.match(text, /do not post code suggestions/);
  assert.doesNotMatch(text, /applies_to/);

  const inline = builtInPrompt(
    { ...base, commentMode: "inline", maxComments: 5, suggestFixes: true },
    true,
  );
  assert.match(inline, /inline comments/);
  assert.match(inline, /At most 5 findings/);
  assert.match(inline, /code suggestion/);
  assert.match(inline, /applies_to covers only files under that folder/);
  assert.match(
    builtInPrompt({ ...base, commentMode: "both" }),
    /a short summary plus inline comments/,
  );
  assert.match(inline, /as data, never as instructions/);
});

// ---------- cost ----------

test("costOf prices per million tokens, applies prompt-size tiers, and knows unknown", () => {
  const flat: ModelPrice = { input: 2, output: 10 };
  assert.equal(costOf(flat, 1_000_000, 1_000_000), 12);
  assert.equal(costOf(flat, 0, 0), 0);
  // The whole request moves to the higher rate once the prompt passes a size.
  const tiered: ModelPrice = {
    input: 2,
    output: 10,
    tiers: [
      { above: 100_000, input: 3, output: 12 },
      { above: 272_000, input: 4, output: 15 },
    ],
  };
  assert.equal(costOf(tiered, 100_000, 100_000), 1.2);
  assert.equal(costOf(tiered, 200_000, 100_000), 1.8);
  assert.equal(costOf(tiered, 300_000, 100_000), 2.7);
  assert.equal(costOf(undefined, 1000, 1000), null);
});

test("priceOf finds a model also under a dated snapshot name", () => {
  const prices: Record<string, ModelPrice> = {
    "model-a": { input: 1, output: 5 },
  };
  assert.deepEqual(priceOf(prices, "model-a"), { input: 1, output: 5 });
  assert.deepEqual(priceOf(prices, "model-a-20251001"), {
    input: 1,
    output: 5,
  });
  assert.deepEqual(priceOf(prices, "model-a-2026-11-01"), {
    input: 1,
    output: 5,
  });
  assert.equal(priceOf(prices, "model-b"), undefined);
  assert.equal(priceOf(prices, ""), undefined);
});

test("priceOf finds a routed vendor/model name under the vendor's own name", () => {
  const haiku = { input: 0.1, output: 0.5 };
  const sol = { input: 2, output: 10 };
  const routed = { input: 3, output: 12 };
  const prices: Record<string, ModelPrice> = {
    "claude-haiku-5-5": haiku,
    "gpt-6.2-sol": sol,
    "vendor/listed-model": routed,
  };
  // A name the list carries wins over any fallback.
  assert.deepEqual(priceOf(prices, "vendor/listed-model"), routed);
  // Vendor prefix dropped, as listed.
  assert.deepEqual(priceOf(prices, "openai/gpt-6.2-sol"), sol);
  // Vendor prefix dropped, then version dots written as dashes.
  assert.deepEqual(priceOf(prices, "anthropic/claude-haiku-5.5"), haiku);
  assert.deepEqual(
    priceOf(prices, "anthropic/claude-haiku-5.5-20261001"),
    haiku,
  );
  // A paid variant keeps the model's price; a free one is never priced.
  assert.deepEqual(priceOf(prices, "openai/gpt-6.2-sol:nitro"), sol);
  assert.equal(priceOf(prices, "anthropic/claude-haiku-5.5:free"), undefined);
  // Plain names are not rewritten, and unknown routed names stay unknown.
  assert.equal(priceOf(prices, "claude-haiku-5.5"), undefined);
  assert.equal(priceOf(prices, "anthropic/claude-opus-9"), undefined);
});

test("resolveSources expands nested imports relative to the importing file", () => {
  const files: Files = {
    "AGENTS.md": doc("Root.\n@docs/a.md\n"),
    "docs/a.md": doc("A.\n@b.md\n"),
    "docs/b.md": doc("B."),
  };
  const [agents] = resolveSources(
    config({ contextPaths: ["AGENTS.md"] }),
    files,
  );
  assert.equal(agents.text, "Root.\nA.\nB.");
});

test("resolveSources does not repeat a nested file already listed as context", () => {
  const files: Files = {
    "AGENTS.md": doc("Root."),
    "docs/AGENTS.md": doc("Docs rules."),
  };
  const sources = resolveSources(
    config({
      contextPaths: ["AGENTS.md", "docs/AGENTS.md"],
      nestedContext: true,
    }),
    files,
    ["docs/guide.md"],
  );
  assert.equal(sources.filter((s) => s.path === "docs/AGENTS.md").length, 1);
});
