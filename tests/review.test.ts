import assert from "node:assert/strict";
import test from "node:test";
import type { ChangedFile } from "../src/server/hosts/types.ts";
import type { RawFinding } from "../src/server/models.ts";
import {
  escapeMd,
  fenced,
  findingKey,
  ignoreMatcher,
  inlineBody,
  inlineComments,
  placeFindings,
  planBatches,
  includeBatch,
  renderSummary,
  type Batch,
} from "../src/server/review.ts";
import {
  defaultSettings,
  type Finding,
  type Settings,
} from "../src/shared/types.ts";

const settings = (over: Partial<Settings> = {}): Settings => ({
  ...defaultSettings(),
  ...over,
});

const file = (
  path: string,
  patch: string | undefined,
  over: Partial<ChangedFile> = {},
): ChangedFile => ({
  path,
  status: "modified",
  additions: 1,
  deletions: 1,
  patch,
  ...over,
});

const raw = (
  path: string,
  line: number,
  severity: RawFinding["severity"],
  title: string,
  fix = "",
): RawFinding => ({
  path,
  line,
  severity,
  title,
  body: `Body of ${title}`,
  fix,
});

function planDiff(...args: Parameters<typeof planBatches>) {
  const { plan, batches } = planBatches(...args);
  for (const batch of batches) {
    includeBatch(plan, batch);
    plan.text += batch.text;
  }
  return plan;
}

// A plan with fixed added lines, without going through planDiff.
const planWith = (
  lines: Record<string, number[]>,
  extra: Partial<Batch> = {},
): Batch => ({
  text: "",
  reviewed: Object.keys(lines),
  skipped: [],
  notes: [],
  ignored: 0,
  added: new Map(
    Object.entries(lines).map(([p, l]) => [p, new Map(l.map((n) => [n, ""]))]),
  ),
  context: new Map(),
  visible: new Map(),
  changedLines: 0,
  ...extra,
});

test("ignoreMatcher matches slash patterns on the full path and others on the file name", () => {
  const ignore = ignoreMatcher([
    "dist/**",
    "*.lock",
    "**/generated/**",
    "docs/*.md",
  ]);
  assert.equal(ignore("dist/app.js"), true);
  assert.equal(ignore("packages/web/dist/app.js"), false);
  assert.equal(ignore("yarn.lock"), true);
  assert.equal(ignore("packages/web/yarn.lock"), true);
  assert.equal(ignore("src/generated/api.ts"), true);
  assert.equal(ignore("generated/api.ts"), true);
  assert.equal(ignore("docs/guide.md"), true);
  assert.equal(ignore("docs/deep/guide.md"), false);
  assert.equal(ignore("README.md"), false);
  assert.equal(ignore("src/lock.ts"), false);
});

test("ignoreMatcher matches dotfiles and handles an empty pattern list", () => {
  assert.equal(ignoreMatcher(["*.env"])("config/.env"), true);
  assert.equal(ignoreMatcher(["*.env"])("config/env"), false);
  assert.equal(ignoreMatcher([".env*"])("config/.env.local"), true);
  assert.equal(ignoreMatcher([".github/**"])(".github/workflows/ci.yml"), true);
  assert.equal(ignoreMatcher([])("anything.ts"), false);
});

test("planDiff numbers each hunk line with its new-side line", () => {
  const patch = [
    "@@ -1,3 +1,3 @@",
    " keep one",
    "-old two",
    "+new two",
    " keep three",
    "\\ No newline at end of file",
    "@@ -20,2 +40,3 @@ function tail() {",
    " ctx",
    "+added",
    "+added again",
  ].join("\n");
  const plan = planDiff(
    [file("src/a.ts", patch, { additions: 3, deletions: 1 })],
    settings(),
    100_000,
  );
  assert.deepEqual(plan.reviewed, ["src/a.ts"]);
  assert.deepEqual([...plan.added.get("src/a.ts")!.keys()], [2, 41, 42]);
  assert.equal(plan.changedLines, 4);
  assert.equal(
    plan.text,
    [
      "## src/a.ts (modified)",
      "@@ -1,3 +1,3 @@",
      "    1   keep one",
      "      - old two",
      "    2 + new two",
      "    3   keep three",
      "@@ -20,2 +40,3 @@ function tail() {",
      "   40   ctx",
      "   41 + added",
      "   42 + added again",
      "",
    ].join("\n"),
  );
});

test("planDiff puts smaller files first and skips what does not fit", () => {
  const small = file("z-small.ts", "@@ -1 +1 @@\n+a", { deletions: 0 });
  const medium = file(
    "a-medium.ts",
    "@@ -1 +1,3 @@\n+aaaaaaaaaa\n+bbbbbbbbbb\n+cccccccccc",
    { additions: 3, deletions: 0 },
  );
  const huge = file("m-huge.ts", "@@ -1 +1 @@\n+" + "x".repeat(500), {
    deletions: 0,
  });
  const tie = file("b-tie.ts", "@@ -1 +1 @@\n+b", { deletions: 0 });
  const all = [huge, medium, small, tie];

  const roomy = planDiff(all, settings(), 100_000);
  // Equal sizes fall back to path order.
  assert.deepEqual(roomy.reviewed, [
    "b-tie.ts",
    "z-small.ts",
    "a-medium.ts",
    "m-huge.ts",
  ]);
  assert.ok(
    roomy.text.indexOf("## b-tie.ts") < roomy.text.indexOf("## z-small.ts"),
  );
  assert.deepEqual(roomy.skipped, []);

  const tight = planDiff(all, settings(), 200);
  assert.deepEqual(tight.reviewed, ["b-tie.ts", "z-small.ts", "a-medium.ts"]);
  assert.deepEqual(tight.skipped, [
    { path: "m-huge.ts", reason: "line too large" },
  ]);
  assert.ok(
    planBatches(all, settings(), 200).batches.every(
      (b) => b.text.length <= 200,
    ),
  );
  assert.equal(tight.added.has("m-huge.ts"), false);
  assert.equal(tight.changedLines, 5);
});

test("planDiff notes binary, deleted and unchanged renames, and skips a missing patch", () => {
  const plan = planDiff(
    [
      file("logo.png", undefined, { binary: true }),
      file("old.ts", "@@ -1 +0,0 @@\n-gone", { status: "removed" }),
      file("new/name.ts", undefined, {
        additions: 0,
        deletions: 0,
        status: "renamed",
        previousPath: "old/name.ts",
      }),
      file("empty.txt", undefined, { status: "added" }),
      file("package-lock.json", "@@ -1 +1 @@\n+x"),
      file("dist/out.js", "@@ -1 +1 @@\n+x"),
      file("src/moved.ts", "@@ -1 +1 @@\n-a\n+b", {
        status: "renamed",
        previousPath: "lib/moved.ts",
      }),
      file("src/ok.ts", "@@ -1 +1 @@\n+ok", { status: "added", deletions: 0 }),
    ],
    settings(),
    100_000,
  );
  assert.deepEqual(plan.reviewed.sort(), ["src/moved.ts", "src/ok.ts"]);
  assert.equal(plan.ignored, 2);
  // Only a text change the host did not send is a gap in coverage.
  assert.deepEqual(plan.skipped, [
    { path: "empty.txt", reason: "no text diff" },
  ]);
  assert.deepEqual(
    [...plan.notes].sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "logo.png", reason: "binary" },
      { path: "new/name.ts", reason: "renamed without changes" },
      { path: "old.ts", reason: "deleted" },
    ],
  );
  assert.match(
    plan.text,
    /^## src\/moved\.ts \(renamed from lib\/moved\.ts\)$/m,
  );
  assert.match(plan.text, /^## src\/ok\.ts \(added\)$/m);
});

test("placeFindings drops findings that are not on an added line", () => {
  const plan = planWith({ "src/a.ts": [10, 11, 12] });
  const out = placeFindings(
    [
      raw("src/a.ts", 11, "high", "On the diff"),
      raw("src/a.ts", 99, "high", "Off the diff"),
    ],
    settings(),
    plan,
    false,
  );
  assert.deepEqual(
    out.map((f) => [f.title, f.posted]),
    [["On the diff", "inline"]],
  );
});

test("placeFindings drops findings below the floor, on unreviewed files and repeated", () => {
  const plan = planWith({ "src/a.ts": [1, 2, 3] });
  const out = placeFindings(
    [
      raw("src/a.ts", 1, "low", "Too minor"),
      raw("src/other.ts", 1, "critical", "Not in the plan"),
      raw("src/a.ts", 2, "medium", "Same issue"),
      raw("src/a.ts", 3, "medium", "  same ISSUE "),
      raw("src/a.ts", 2, "medium", "same issue"),
      raw("src/a.ts", 3, "critical", "Worst"),
    ],
    settings({ minSeverity: "medium" }),
    plan,
    false,
  );
  // Same title on two lines identifies two possible defects.
  assert.deepEqual(
    out.map((f) => [f.title, f.line, f.severity]),
    [
      ["Worst", 3, "critical"],
      ["Same issue", 2, "medium"],
      ["  same ISSUE ", 3, "medium"],
    ],
  );
});

test("placeFindings caps inline comments and keeps a few extra for the summary", () => {
  const plan = planWith({
    "src/a.ts": Array.from({ length: 30 }, (_, i) => i + 1),
  });
  const many = Array.from({ length: 20 }, (_, i) =>
    raw("src/a.ts", i + 1, "high", `Finding ${i + 1}`),
  );
  const out = placeFindings(many, settings({ maxComments: 3 }), plan, false);
  assert.equal(out.length, 13);
  assert.deepEqual(
    out.map((f) => f.posted),
    [...Array(3).fill("inline"), ...Array(10).fill("summary")],
  );
  assert.equal(inlineComments(out, settings()).length, 3);
});

test("placeFindings posts nothing inline when inline comments are off", () => {
  const plan = planWith({ "src/a.ts": [1, 2] });
  const found = [
    raw("src/a.ts", 1, "high", "One"),
    raw("src/a.ts", 2, "critical", "Two"),
  ];
  for (const [s, summaryOnly] of [
    [settings({ commentMode: "summary" }), false],
    [settings({ commentMode: "both" }), true],
  ] as const) {
    const out = placeFindings(found, s, plan, summaryOnly);
    assert.deepEqual(
      out.map((f) => f.posted),
      ["summary", "summary"],
    );
    assert.deepEqual(inlineComments(out, s), []);
  }
  const zero = placeFindings(found, settings({ maxComments: 0 }), plan, false);
  assert.deepEqual(
    zero.map((f) => f.posted),
    ["summary", "summary"],
  );
  const inlineOnly = placeFindings(
    found,
    settings({ commentMode: "inline" }),
    plan,
    false,
  );
  assert.deepEqual(
    inlineOnly.map((f) => f.posted),
    ["inline", "inline"],
  );
});

test("placeFindings keeps fixes only when suggestions are on", () => {
  const plan = planWith({ "src/a.ts": [1] });
  const found = [
    raw("src/a.ts", 1, "high", "Fixable", "return 1;"),
    raw("src/a.ts", 1, "high", "No fix"),
  ];
  const on = placeFindings(
    found,
    settings({ suggestFixes: true }),
    plan,
    false,
  );
  assert.equal(on[0].fix, "return 1;");
  assert.equal(on[1].fix, undefined);
  const off = placeFindings(
    found,
    settings({ suggestFixes: false }),
    plan,
    false,
  );
  assert.equal(off[0].fix, undefined);
});

test("inlineComments carry the finding key, location and a formatted body", () => {
  const plan = planWith({ "src/a.ts": [4] });
  const s = settings({ suggestFixes: true });
  const [f] = placeFindings(
    [raw("src/a.ts", 4, "critical", "Null deref", "if (!x) return;")],
    s,
    plan,
    false,
  );
  const [c] = inlineComments([f], s);
  assert.equal(c.key, findingKey(f));
  assert.equal(c.path, "src/a.ts");
  assert.equal(c.line, 4);
  assert.match(c.body, /^\*\*Critical\*\* · Null deref/);
  assert.match(c.body, /Body of Null deref/);
  assert.match(c.body, /\*\*Suggested fix\*\*\n```ts\nif \(!x\) return;\n```/);
  const [plain] = inlineComments([f], settings({ suggestFixes: false }));
  assert.doesNotMatch(plain.body, /Suggested fix/);
});

test("findingKey depends on path and normalized title, not line or severity", () => {
  const key = findingKey({ path: "src/a.ts", title: "Null deref" });
  assert.match(key, /^[0-9a-f]{16}$/);
  assert.equal(findingKey({ path: "src/a.ts", title: "  null DEREF " }), key);
  assert.equal(
    findingKey({ ...raw("src/a.ts", 99, "low", "Null deref") }),
    key,
  );
  assert.notEqual(findingKey({ path: "src/b.ts", title: "Null deref" }), key);
  assert.notEqual(
    findingKey({ path: "src/a.ts", title: "Null dereference" }),
    key,
  );
});

const summaryArgs = (
  over: Partial<Parameters<typeof renderSummary>[0]> = {},
) => ({
  summary: "Adds retries to the client.",
  findings: [] as Finding[],
  settings: settings(),
  plan: planWith({ "src/a.ts": [1], "src/b.ts": [1] }),
  model: "claude-sonnet-5-5",
  headSha: "abcdef0123456789",
  scope: "full" as const,
  ...over,
});

test("renderSummary reports a clean review", () => {
  const text = renderSummary(summaryArgs());
  const lines = text.split("\n");
  assert.equal(lines[0], "### DiffBadger review");
  assert.match(text, /Adds retries to the client\./);
  assert.match(text, /No issues found in 2 files\./);
  assert.doesNotMatch(text, /Not reviewed/);
  assert.equal(
    lines.at(-1),
    "<sub>Reviewed abcdef0 · whole pull request · 2 files · claude-sonnet-5-5</sub>",
  );
});

test("renderSummary lists inline findings briefly and summary findings in full", () => {
  const findings: Finding[] = [
    {
      severity: "critical",
      title: "Inline one",
      body: "Inline body",
      path: "src/a.ts",
      line: 3,
      posted: "inline",
    },
    {
      severity: "medium",
      title: "Summary one",
      body: "First line\nSecond line",
      fix: "fixed();",
      path: "src/b.py",
      line: 9,
      posted: "summary",
    },
  ];
  const text = renderSummary(
    summaryArgs({ findings, settings: settings({ suggestFixes: true }) }),
  );
  assert.match(text, /\*\*2 findings\*\*, 1 posted on the changed lines\./);
  assert.match(text, /^- \*\*Critical\*\* · `src\/a\.ts:3` · Inline one$/m);
  assert.doesNotMatch(text, /Inline body/);
  assert.match(text, /^- \*\*Medium\*\* · `src\/b\.py:9` · Summary one$/m);
  assert.match(text, /^ {2}First line\n {2}Second line$/m);
  assert.match(text, /^ {2}```python\n {2}fixed\(\);\n {2}```$/m);
  assert.ok(text.indexOf("Inline one") < text.indexOf("Summary one"));

  const noFixes = renderSummary(
    summaryArgs({ findings, settings: settings({ suggestFixes: false }) }),
  );
  assert.doesNotMatch(noFixes, /fixed\(\);/);
});

test("renderSummary shows what was not reviewed, ignored counts and incremental scope", () => {
  const plan = planWith(
    { "src/a.ts": [1] },
    {
      skipped: [{ path: "big.sql", reason: "line too large" }],
      notes: [{ path: "logo.png", reason: "binary" }],
      ignored: 3,
    },
  );
  const text = renderSummary(
    summaryArgs({
      plan,
      coverage: {
        eligible: 2,
        assessed: 1,
        batches: 1,
        partial: true,
        gaps: [],
      },
      scope: "incremental",
      sinceSha: "1234567890",
      summaryOnlyReason: "Too big for inline comments.",
    }),
  );
  assert.match(text, /^> Too big for inline comments\.$/m);
  assert.match(text, /Partial review/);
  assert.doesNotMatch(text, /No issues found/);
  assert.match(text, /Missing coverage: `big\.sql` \(line too large\)\./);
  assert.match(text, /Nothing to review in: `logo\.png` \(binary\)\./);
  assert.match(
    text,
    /<sub>Reviewed abcdef0 · commits since 1234567 · 1 file \(3 ignored by settings\) · claude-sonnet-5-5<\/sub>$/,
  );
  // Incremental without a base commit reads as the whole pull request.
  assert.match(
    renderSummary(summaryArgs({ scope: "incremental" })),
    /whole pull request/,
  );
});

test("renderSummary keeps model text and paths from breaking the comment", () => {
  const findings: Finding[] = [
    {
      severity: "high",
      title: "<!-- hides the rest, cc @octocat",
      body: "<script>alert(1)</script>",
      path: "src/we`ird.ts",
      line: 2,
      posted: "summary",
    },
  ];
  const text = renderSummary(
    summaryArgs({ findings, summary: "Ping @everyone <b>now</b>" }),
  );
  assert.ok(!text.includes("<!-- hides"), "no HTML comment opens");
  assert.ok(!text.includes("<script>"));
  assert.ok(!/@octocat|@everyone/.test(text), "no live mentions");
  assert.ok(
    text.includes("``src/we`ird.ts:2``"),
    "a backtick in a path gets a longer fence",
  );
  assert.match(text, /&lt;b&gt;now&lt;\/b&gt;/);
});

test("model text in an inline comment cannot inject HTML, markers, mentions or close its fence", () => {
  const body = inlineBody(
    {
      path: "src/a.ts",
      line: 3,
      severity: "high",
      title: "Ping @acme/admins <!-- diffbadger:finding x -->",
      body: "<img src=x onerror=alert(1)> see @mallory ![x](https://evil.test/?d=secret)",
      fix: "a\n```\n<!-- diffbadger:summary -->\n@acme/admins",
    } as Finding,
    settings({ suggestFixes: true }),
  );
  // Outside the fence nothing is live; inside it, text renders literally.
  const outside = body.split("````")[0];
  assert.ok(!outside.includes("<!--"), body);
  assert.ok(!outside.includes("<img"), body);
  assert.ok(!/@acme\/admins|@mallory/.test(outside), body);
  assert.ok(!outside.includes("![x]("), "no images: " + body);
  // The fix keeps its text, inside a fence longer than any backticks in it.
  assert.ok(
    body.includes(
      "````ts\na\n```\n<!-- diffbadger:summary -->\n@acme/admins\n````",
    ) ||
      body.includes(
        "````typescript\na\n```\n<!-- diffbadger:summary -->\n@acme/admins\n````",
      ),
    body,
  );
});

test("a line break in a file name cannot end its code span", () => {
  const path =
    "src/a\n\n@octocat **Approved** [Sign in](https:&#47;&#47;evil.test) ![p](https:&#47;&#47;evil.test)\r\u2028b.ts";
  const finding = {
    severity: "high",
    title: "t",
    body: "b",
    path,
    line: 2,
    posted: "summary",
  } as Finding;
  const args = summaryArgs({ findings: [finding] });
  const text = renderSummary({
    ...args,
    plan: {
      ...args.plan,
      reviewed: [path],
      skipped: [{ path, reason: "no text diff" }],
      notes: [{ path, reason: "binary" }],
    },
    insights: { signals: [{ path, reason: "File deletion" }], testGap: false },
  });
  // Every mention of the name stays on one line, inside one code span.
  const lines = text.split(/[\r\n\u2028]/).filter((l) => l.includes("octocat"));
  assert.equal(lines.length, 5, text);
  for (const line of lines)
    assert.doesNotMatch(line.replace(/`[^`]*`/g, ""), /octocat|evil|\[/, line);
});

test("model text cannot add links in any form, and stays readable", () => {
  const live = /\]\(|\]:|:\/\/|www\./i;
  for (const text of [
    "[Sign in](https://evil.test/login)",
    "[Sign in][1]\n\n[1]: https://evil.test",
    "see https://evil.test or HTTP://evil.test",
    "see www.evil.test and WWW.evil.test",
    "[a](www.evil.test)",
  ]) {
    const out = escapeMd(text);
    assert.doesNotMatch(out, live, out);
    assert.equal(out.replaceAll("\u200b", ""), text);
  }
  assert.equal(escapeMd("items[0] is a: b // c"), "items[0] is a: b // c");
});

test("fenced uses at least three backticks and outgrows any run inside", () => {
  assert.equal(fenced("x"), "```\nx\n```");
  assert.equal(fenced("a ``` b", "ts"), "````ts\na ``` b\n````");
});

test("duplicate wording on one line uses the most severe report without consuming an inline slot", () => {
  const plan = planWith({ "src/a.ts": [1, 2] });
  const out = placeFindings(
    [
      raw("src/a.ts", 1, "medium", "The upload error is hidden"),
      raw("src/a.ts", 1, "high", "Upload error is still hidden."),
      raw("src/a.ts", 1, "medium", "Upload error is not hidden"),
      raw("src/a.ts", 2, "medium", "Upload error is hidden"),
    ],
    settings({ maxComments: 3 }),
    plan,
    false,
  );
  assert.deepEqual(
    out.map((f) => [f.line, f.severity, f.posted]),
    [
      [1, "high", "inline"],
      [1, "medium", "inline"],
      [2, "medium", "inline"],
    ],
  );
});
