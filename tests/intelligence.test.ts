import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/server/analysis.ts";
import { reconcile, type Memory } from "../src/server/continuity.ts";
import { planBatches, renderSummary } from "../src/server/review.ts";
import type { ChangedFile, PullFacts } from "../src/server/hosts/types.ts";
import { defaultSettings, type Finding } from "../src/shared/types.ts";

const settings = defaultSettings();
const memory: Memory = { issues: [], dependencies: [], incomplete: false };
function file(path: string, lines: string[]): ChangedFile {
  return {
    path,
    status: "added",
    additions: lines.length,
    deletions: 0,
    patch:
      "@@ -0,0 +1," +
      lines.length +
      " @@\n" +
      lines.map((l) => "+" + l).join("\n"),
  };
}
const pull: PullFacts = {
  number: 1,
  headSha: "abcdef0",
  baseSha: "1234567",
  state: "open",
  title: "change",
  body: "",
  author: "dev",
  authorIsBot: false,
  draft: false,
  sourceBranch: "feature",
  targetBranch: "main",
  labels: [],
  url: "",
};
const change = file("auth.ts", ["allow();", "allow();"]);
const finding = {
  path: change.path,
  line: 1,
  title: "Wrong access",
  severity: "high" as const,
  body: "No check",
  fix: "",
};
const input = {
  files: [change],
  pull,
  memory,
  scope: "full" as const,
  settings,
  maxChars: 200000,
  summaryOnly: false,
  sources: async () => [],
  evidence: async () => ({
    excerpts: [],
    dependencies: new Map(),
    unavailable: false,
  }),
};
const answer = {
  summary: "Change",
  findings: [finding],
  inputTokens: 200,
  outputTokens: 100,
};

test("the original 1,620-line example retains every anchor across bounded calls", async () => {
  const files = [
    file("small.ts", Array(20).fill("x")),
    file(
      "large.ts",
      Array.from(
        { length: 1600 },
        (_, i) => "export const id" + i + " = '" + "a".repeat(115) + "';",
      ),
    ),
  ];
  const result = await analyze({
    ...input,
    files,
    ask: async () => ({ ...answer, findings: [] }),
  });
  assert.equal(result.coverage.batches, 2);
  assert.equal(result.coverage.assessed, 1620);
  assert.equal(result.coverage.partial, false);
  assert.equal(result.plan.added.get("large.ts")?.size, 1600);
});
test("risk and prior issues first, no silent loss when four batches run out", () => {
  const files = [
    file("a.ts", ["a"]),
    change,
    file("old.ts", ["A longer line"]),
    file("huge.ts", Array(300).fill("line".repeat(10))),
  ];
  const { plan, batches } = planBatches(
    files,
    settings,
    120,
    new Set(["old.ts"]),
  );
  assert.equal(batches.length, 4);
  assert.equal(batches[0].reviewed[0], "old.ts");
  assert.equal(
    batches.flatMap((b) => b.reviewed).filter((p) => p !== "old.ts")[0],
    "auth.ts",
  );
  assert.ok(batches.every((b) => b.text.length <= 120));
  assert.ok(plan.skipped.some((g) => g.reason === "batch limit"));
});
test("reject invented verification results and proposals that lack a changed anchor, as notes", async () => {
  const calls: string[] = [];
  const result = await analyze({
    ...input,
    ask: async (system, user) => {
      calls.push(system);
      if (calls.length === 1)
        return { ...answer, findings: [finding, { ...finding, line: 77 }] };
      assert.doesNotMatch(user, /"line":77/);
      return { ...answer, findings: [{ ...finding, title: "New claim" }] };
    },
  });
  assert.match(calls[1], /Verification pass/);
  assert.deepEqual(result.raw, []);
  // Every changed line was still assessed, so model mistakes are not a gap.
  assert.equal(result.coverage.partial, false);
  assert.deepEqual(result.coverage.gaps, [
    "Unanchored proposals withheld",
    "Unmatched verification result withheld",
  ]);
});
test("deleted, binary and unchanged renamed files do not make a review partial", async () => {
  const result = await analyze({
    ...input,
    files: [
      change,
      {
        ...change,
        path: "gone.ts",
        status: "removed",
        additions: 0,
        deletions: 9,
        patch: "@@ -1,9 +0,0 @@",
      },
      {
        path: "logo.png",
        status: "modified",
        additions: 0,
        deletions: 0,
        binary: true,
      },
      {
        path: "new.ts",
        previousPath: "old.ts",
        status: "renamed",
        additions: 0,
        deletions: 0,
      },
    ],
    ask: async () => ({ ...answer, findings: [] }),
  });
  assert.equal(result.coverage.partial, false);
  assert.equal(result.coverage.eligible, 2);
  assert.equal(result.coverage.assessed, 2);
  assert.deepEqual(result.plan.notes.map((n) => n.path).sort(), [
    "gone.ts",
    "logo.png",
    "new.ts",
  ]);
});
test("a failed verification withholds that batch and keeps successful work", async () => {
  const result = await analyze({
    ...input,
    maxChars: 100,
    files: [change, file("b.ts", ["b".repeat(48)])],
    ask: async (system, user) => {
      if (system.includes("Verification pass"))
        throw Error("untrusted details");
      return user.includes("## auth.ts") ? answer : { ...answer, findings: [] };
    },
  });
  assert.equal(result.coverage.assessed, 1);
  assert.equal(result.coverage.eligible, 3);
  assert.equal(result.coverage.partial, true);
  assert.deepEqual(result.raw, []);
  const summary = renderSummary({
    ...input,
    ...result,
    model: "fake",
    headSha: pull.headSha,
    findings: [],
  });
  assert.match(summary, /Partial review/);
  assert.doesNotMatch(
    summary,
    /No issues|whole pull request|untrusted details/,
  );
});
test("a verifier can reject the entire proposal and its summary", async () => {
  const result = await analyze({
    ...input,
    ask: async (system) =>
      system.includes("Verification pass")
        ? { ...answer, summary: "Checked", findings: [] }
        : answer,
  });
  assert.equal(result.summary, "Checked");
  assert.deepEqual(result.raw, []);
});
test("two equal titles remain distinct, moves and rewording keep identity, uncertain rechecks stay open", () => {
  const f: Finding = { ...finding, posted: "inline" };
  const plan = planBatches([change], settings, 1000).batches[0];
  const first = reconcile(
    memory,
    [f, { ...f, line: 2 }],
    plan,
    [change],
    false,
  );
  const ids = first.findings.map((i) => i.id);
  assert.notEqual(ids[0], ids[1]);
  const old = { ...memory, issues: first.issues };
  const moved = file(change.path, [
    "// moved",
    "// code",
    "allow();",
    "allow();",
  ]);
  const second = reconcile(
    old,
    [
      { ...f, line: 3, title: "Rephrased" },
      { ...f, line: 4 },
    ],
    planBatches([moved], settings, 1000).batches[0],
    [moved],
    false,
  );
  assert.deepEqual(
    second.findings.map((i) => i.id),
    ids,
  );
  const dismissed = structuredClone(old);
  dismissed.issues[1].status = "dismissed";
  const movedAgain = reconcile(
    dismissed,
    [
      { ...f, line: 3 },
      { ...f, line: 4 },
    ],
    planBatches([moved], settings, 1000).batches[0],
    [moved],
    false,
  );
  assert.deepEqual(
    movedAgain.findings.map((i) => i.id),
    [ids[0]],
  );
  const fix = file(change.path, ["deny();"]);
  const checked = planBatches([fix], settings, 1000).batches[0];
  assert.ok(
    reconcile(old, [], checked, [fix], true).progress.every(
      (i) => i.state === "carried",
    ),
  );
  assert.ok(
    reconcile(old, [], plan, [change], false).progress.every(
      (i) => i.state === "carried",
    ),
  );
  const fixed = reconcile(old, [], checked, [fix], false);
  assert.ok(fixed.progress.every((i) => i.state === "fixed"));
  const back = reconcile(
    { ...memory, issues: fixed.issues },
    [f],
    plan,
    [change],
    false,
  );
  assert.equal(back.findings[0].state, "reopened");
  assert.equal(back.findings[0].id, ids[0]);
});
test("changed modules keep dependency links without sending a second copy of their source", async () => {
  const files = [
    file("src/a.ts", ["import {run} from './b.js';"]),
    file("src/b.ts", ["export function run(){}"]),
  ];
  const result = await analyze({
    ...input,
    files,
    ask: async () => ({ ...answer, findings: [] }),
  });
  const links = new Map(result.dependencies);
  assert.deepEqual(links.get("src/a.ts"), ["src/b.ts"]);
  assert.deepEqual(links.get("src/b.ts"), ["src/a.ts"]);
});

const staleKey = [
  "const [saved,setSaved] = useState(null);",
  "setSaved(input);",
  "const enabled = saved === input;",
];

test("a clean first pass with a reuse risk gets one fresh search and verifies any new candidates", async () => {
  const phases: string[] = [];
  const result = await analyze({
    ...input,
    files: [file("auth.ts", staleKey)],
    ask: async (system, user) => {
      phases.push(system);
      if (phases.length === 1)
        return { ...answer, summary: "First pass", findings: [] };
      if (phases.length === 2) {
        assert.doesNotMatch(user, /First pass/);
        return answer;
      }
      assert.match(user, /Wrong access/);
      return { ...answer, summary: "Confirmed" };
    },
  });
  assert.equal(phases.length, 3);
  assert.match(phases[1], /Independent second analysis/);
  assert.match(phases[2], /Verification pass/);
  assert.match(phases[2], /two contracts/);
  assert.equal(result.raw.length, 1);
  assert.equal(result.summary, "Confirmed");
  assert.equal(result.coverage.assessed, 3);
});

test("a second search cannot publish unchecked findings or silently hide failure", async () => {
  const files = [file("session.ts", staleKey)];
  for (const fail of [false, true]) {
    let calls = 0;
    const result = await analyze({
      ...input,
      files,
      ask: async () => {
        calls++;
        if (calls === 2) {
          if (fail) throw Error("private failure");
          return { ...answer, findings: [{ ...finding, path: "session.ts" }] };
        }
        return { ...answer, findings: [] };
      },
    });
    assert.equal(calls, fail ? 2 : 3);
    assert.deepEqual(result.raw, []);
    assert.equal(result.coverage.partial, fail);
    if (fail)
      assert.deepEqual(result.coverage.gaps, [
        "Batch 1 second analysis failed",
        "session.ts (second analysis failed)",
      ]);
  }
});

test("second analysis respects review-wide limits and skips summaries, simple changes and malformed replies", async () => {
  const files = Array.from({ length: 4 }, (_, i) =>
    file("file" + i + ".ts", staleKey),
  );
  for (const [selected, summaryOnly, malformed, expected] of [
    [files, false, false, 4],
    [files.slice(0, 3), false, false, 4],
    [files.slice(0, 1), true, false, 1],
    [[change], false, false, 1],
    [files.slice(0, 1), false, true, 1],
  ] as const) {
    let calls = 0;
    const result = await analyze({
      ...input,
      files: [...selected],
      maxChars: 160,
      summaryOnly,
      ask: async () => {
        calls++;
        return { ...answer, findings: [], malformed };
      },
    });
    assert.equal(result.coverage.batches, selected.length);
    assert.equal(calls, expected);
    assert.equal(result.coverage.partial, false);
    assert.equal(
      result.coverage.gaps.includes("Malformed proposals withheld"),
      malformed,
    );
  }
});

test("large multi-file reviews with async work and hooks skip an unfocused second search", async () => {
  let calls = 0;
  await analyze({
    ...input,
    files: [
      file("load.ts", ["const data = await fetch(url);"]),
      file("other.ts", [
        "useEffect(() => reload());",
        ...Array(110).fill("run();"),
      ]),
    ],
    ask: async () => {
      calls++;
      return { ...answer, findings: [] };
    },
  });
  assert.equal(calls, 1);
});

test("focused checks stay within the triggering batch and skip size-limited summaries", async () => {
  const files = [
    file("job.js", ["sql('DROP SCHEMA ' + tenant);"]),
    file("normal.js", ["run();".repeat(10)]),
  ];
  for (const summaryOnly of [false, true]) {
    const calls: string[][] = [];
    const result = await analyze({
      ...input,
      files,
      summaryOnly,
      maxChars: 120,
      ask: async (system, user, _verify, _state, checks) => {
        calls.push(checks ?? []);
        const focused = user.includes("## job.js") && !summaryOnly;
        assert.equal(system.includes("shared server"), focused);
        assert.equal(user.includes("Sites to check"), focused);
        return { ...answer, findings: [] };
      },
    });
    assert.equal(result.coverage.partial, false);
    assert.deepEqual(calls, [summaryOnly ? [] : ["cleanup"], []]);
  }
});

test("a reworded finding cannot take the ID of an exact match on the same line", () => {
  const f: Finding = { ...finding, posted: "inline" };
  const plan = planBatches([change], settings, 1000).batches[0];
  const first = reconcile(memory, [f], plan, [change], false);
  const old = { ...memory, issues: first.issues };
  // The new claim comes first; the exact title must still keep its ID.
  const second = reconcile(
    old,
    [{ ...f, title: "Another claim" }, f],
    plan,
    [change],
    false,
  );
  const byTitle = new Map(second.findings.map((i) => [i.title, i]));
  assert.equal(byTitle.get(f.title)?.id, first.findings[0].id);
  assert.equal(byTitle.get(f.title)?.state, "existing");
  assert.equal(byTitle.get("Another claim")?.state, "new");
});

test("identical lines are counted across the whole pull request when its patches are given", () => {
  const f: Finding = { ...finding, line: 2, posted: "inline" };
  // A full review sees both copies of allow(); an incremental one sees only
  // the second, which was added by the latest push.
  const whole = planBatches([change], settings, 1000).batches[0];
  const full = reconcile(memory, [f], whole, [change], false);
  const delta: ChangedFile = {
    ...change,
    additions: 1,
    patch: "@@ -1 +1,2 @@\n allow();\n+allow();",
  };
  const part = planBatches([delta], settings, 1000).batches[0];
  const scoped = reconcile(memory, [f], part, [delta], false);
  assert.notEqual(scoped.findings[0].id, full.findings[0].id);
  const steady = reconcile(memory, [f], part, [delta], false, [change]);
  assert.equal(steady.findings[0].id, full.findings[0].id);
});

test("a file of identical lines is matched in linear time", () => {
  const big = file("same.txt", Array<string>(60_000).fill("x"));
  const plan = planBatches([big], settings, 200_000).batches[0];
  const started = Date.now();
  reconcile(memory, [], plan, [big], false, [big]);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
});

test("a clean targeted search preserves the original batch summary and does not authorize a finding", async () => {
  const result = await analyze({
    ...input,
    files: [
      file("state.ts", staleKey),
      file("other.ts", ["export const count = 42;"]),
    ],
    ask: async (system, user) => {
      const second = system.includes("Independent second analysis");
      if (second) {
        assert.match(user, /Transition to check/);
        assert.match(user, /written at line 2 can match again at line 3/);
      }
      return {
        ...answer,
        findings: [],
        summary: second ? "No state issue" : "Changes state and count",
      };
    },
  });
  assert.equal(result.summary, "Changes state and count");
  assert.deepEqual(result.raw, []);
});

test("nearby edits keep a unique open finding without inferring fixes or copying dismissals", () => {
  const first: Finding = {
    ...finding,
    posted: "inline",
    title: "A standing save error hides the new upload refusal",
  };
  const reported = file(first.path, ["showAlert(saveState.error || error);"]);
  const check = (
    prior: Memory,
    changed: ChangedFile,
    findings: Finding[],
    partial = false,
  ) =>
    reconcile(
      prior,
      findings,
      planBatches([changed], settings, 4000).batches[0],
      [changed],
      partial,
    );
  const old = { ...memory, issues: check(memory, reported, [first]).issues };
  const next = {
    ...first,
    line: 17,
    title: "A standing save error still hides the upload refusal",
  };
  const moved = file(first.path, [
    ...Array<string>(16).fill("// moved"),
    "showAlert(saveState.error || error, title);",
  ]);
  const repeat = check(old, moved, [next]);
  assert.equal(repeat.findings[0].state, "existing");
  assert.equal(repeat.findings[0].id, old.issues[0].id);
  assert.equal(repeat.issues.length, 1);
  assert.deepEqual(repeat.progress, []);
  assert.equal(check(old, moved, [next], true).findings[0].state, "new");
  assert.equal(
    check(old, moved, [{ ...next, title: "The new upload is rejected" }])
      .findings[0].state,
    "new",
  );
  assert.equal(
    check(old, file(first.path, ["if (failed) retry();"]), [first]).findings[0]
      .state,
    "new",
  );
  const opposite = {
    ...next,
    title: "Standing save error never hides upload refusal",
  };
  assert.equal(check(old, moved, [opposite]).findings[0].state, "new");
  const ambiguous = file(first.path, [
    "showAlert(saveState.error || error, left);",
    "showAlert(saveState.error || error, right);",
  ]);
  assert.deepEqual(
    check(old, ambiguous, [first, { ...first, line: 2 }]).findings.map(
      (f) => f.state,
    ),
    ["new", "new"],
  );
  const originalStillPresent = file(first.path, [
    "showAlert(saveState.error || error);",
    "showAlert(saveState.error || error, title);",
  ]);
  assert.equal(
    check(old, originalStillPresent, [{ ...first, line: 2 }]).findings[0].state,
    "new",
  );
  const restored = check(
    { ...memory, issues: repeat.issues },
    originalStillPresent,
    [first, { ...next, line: 2 }],
  );
  assert.notEqual(restored.findings[0].id, restored.findings[1].id);
  assert.equal(restored.findings[1].id, old.issues[0].id);
  old.issues[0].status = "dismissed";
  assert.equal(check(old, moved, [next]).findings[0].state, "new");
});
