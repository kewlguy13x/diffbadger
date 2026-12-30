import assert from "node:assert/strict";
import test from "node:test";
import { cleanAnswer } from "../src/server/models.ts";
import type { ReviewCheck } from "../src/server/reviewChecks.ts";
import { change, replay } from "./fakes/analysis.ts";

const cleanup = [
  "const rows = query('SELECT name FROM inventory');",
  "if (process.env.CI) {",
  "  for (const name of rows) sql('DROP DATABASE ' + name);",
  "}",
].join("\n");
const binding = [
  "if (ts.isVariableStatement(item)) collect(item);",
  "if (ts.isForOfStatement(item)) collect(item.initializer);",
].join("\n");
const ordering = [
  "function stale(a, b) { return a.savedAt < b.savedAt; }",
  "if (stale(row, last)) return;",
  "apply(merge(current, await approve()));",
  "apply(merge(current, await cancel()));",
  "function merge(current, next) {",
  "  return current.updatedAt > next.updatedAt ? current : next;",
  "}",
].join("\n");
const refresh = [
  "useEffect(() => {",
  "  if (key.current === JSON.stringify(layout)) return;",
  "  reload();",
  "}, [address, layout]);",
].join("\n");

function sites(user: string): ReviewCheck[] {
  const marker = "\nSites to check (untrusted data): ";
  assert.ok(user.includes(marker));
  return JSON.parse(user.split(marker)[1]);
}

test("focused questions point to the changed guard, its inputs and callers, even alongside other issues", async () => {
  const files = [
    change("loader.tsx", undefined, refresh),
    change("visitor.ts", undefined, binding),
    change("store.js", undefined, ordering),
    change("job.mjs", undefined, cleanup),
  ];
  const { prompts, findings } = await replay(files, {});
  assert.equal(prompts.length, 1);
  const { system, user } = prompts[0];
  assert.match(system, /shared server/);
  assert.match(system, /undo an edit/);
  assert.match(system, /for-in/);
  assert.match(system, /authoritative mutation/);
  assert.deepEqual(
    sites(user).sort((a, b) => a.kind.localeCompare(b.kind)),
    [
      { kind: "binding", path: "visitor.ts", line: 2, related: [1] },
      { kind: "cleanup", path: "job.mjs", line: 3, related: [2] },
      { kind: "ordering", path: "store.js", line: 6, related: [5, 3, 4] },
      { kind: "refresh", path: "loader.tsx", line: 2, related: [1, 4] },
    ],
  );
  assert.deepEqual(findings, []);
});

test("refresh excerpts follow the guard across a large shift and stay masked beyond the first eight paths", async () => {
  const path = "edit.tsx";
  const old = [
    ...Array(10).fill("// before form"),
    "const read = () => fetch(address);",
    "const password = 'fictional-value';",
    ...Array(14).fill("// unchanged"),
    "useEffect(reload, [address, layout]);",
    ...Array(18).fill("// unchanged"),
    "const write = () => fetch(address, {method:'PATCH'});",
    ...Array(78).fill("// unrelated"),
    "const unrelated = () => fetch(other);",
  ].join("\n");
  const { prompts, reads } = await replay(
    [
      ...Array.from({ length: 10 }, (_, i) =>
        change(i + ".ts", undefined, "export const v = 1;"),
      ),
      change(
        path,
        old,
        "// inserted\n".repeat(100) +
          old.replace("useEffect(reload, [address, layout]);", refresh),
      ),
    ],
    { [path]: old },
  );
  assert.deepEqual(reads, [path]);
  const { user, system } = prompts[0];
  assert.equal(user.match(/"revision":"PR head"/g)?.length, 2);
  assert.match(user, /111 \| const read =/);
  assert.match(user, /149 \| const write =/);
  assert.doesNotMatch(user, /fictional-value|const unrelated/);
  assert.doesNotMatch(
    system,
    /const read|const write|edit\.tsx|fictional-value/,
  );
});

test("a rename from a sensitive path cannot supply PR head request excerpts", async () => {
  const before = [
    "fetch(privateAddress);",
    ...Array(10).fill("// unchanged"),
    "useEffect(reload, [address, layout]);",
  ].join("\n");
  const after = before.replace(
    "useEffect(reload, [address, layout]);",
    refresh,
  );
  const { prompts } = await replay(
    [
      {
        ...change("edit.tsx", before, after),
        status: "renamed",
        previousPath: "secrets.tsx",
      },
    ],
    { "secrets.tsx": before },
  );
  assert.equal(sites(prompts[0].user)[0].kind, "refresh");
  assert.doesNotMatch(prompts[0].user, /privateAddress/);
});

test("production names ending in lowercase test keep their checks while test files stay excluded", async () => {
  const production = ["src/latest.ts", "contest.js", "attest.sql"];
  const fixtures = [
    "InvoiceTest.ts",
    "InvoiceTests.cs",
    "file.test.js",
    "job_test.py",
    "test.ts",
    "specs/job.js",
  ];
  const check = (paths: string[]) =>
    replay(
      paths.map((path) => change(path, undefined, cleanup)),
      {},
    );
  const { prompts } = await check(production);
  assert.deepEqual(
    sites(prompts[0].user)
      .map((s) => s.path)
      .sort(),
    production.sort(),
  );
  assert.doesNotMatch(
    (await check(fixtures)).prompts[0].user,
    /Sites to check/,
  );
});

test("timestamp comparisons in arrow functions point to the right callers", async () => {
  for (const [declaration, line] of [
    ["const merge = (a, b) => a.updatedAt > b.updatedAt ? a : b;", 4],
    [
      "const merge = (a: Row, b: Row): Row => {\n  if (!b) { return a; }\n  return a.updatedAt > b.updatedAt ? a : b;\n};",
      6,
    ],
    ["const merge = (a, b) =>\n  a.updatedAt > b.updatedAt ? a : b;", 5],
    [
      "const merge = (a, b = latest()) => a.updatedAt > b.updatedAt ? a : b;",
      4,
    ],
  ] as const) {
    const code = [
      "function previous() { return 1; }",
      "previous();",
      "apply(merge(current, await approve()));",
      declaration,
      "function later() { return 2; }",
      "apply(merge(current, await cancel()));",
    ].join("\n");
    const { prompts } = await replay([change("store.ts", undefined, code)], {});
    assert.deepEqual(sites(prompts[0].user), [
      {
        kind: "ordering",
        path: "store.ts",
        line,
        related: [4, 3, code.split("\n").length],
      },
    ]);
  }
});

test("a nested arrow comparator belongs to its own callers", async () => {
  const code = [
    "function setup() {",
    "  const merge = (",
    "    a: Row, b: Row,",
    "  ) => {",
    "    log('}'); // }",
    "    return a.updatedAt > b.updatedAt ? a : b;",
    "  };",
    "  return merge(row, saved);",
    "}",
    "setup();",
    "setup();",
  ].join("\n");
  const { prompts } = await replay([change("store.ts", undefined, code)], {});
  assert.deepEqual(sites(prompts[0].user), [
    { kind: "ordering", path: "store.ts", line: 6, related: [2, 8] },
  ]);
});

test("comparisons outside a completed function do not inherit its callers", async () => {
  for (const declaration of [
    "function read() { return row; }",
    "function read() {\n  return { item: row };\n}",
    "const read = () => row;",
    "const read = () => { return row; };",
  ]) {
    const code = [
      declaration,
      "const row = read();",
      "const fresh = row.updatedAt > last;",
    ].join("\n");
    const { prompts } = await replay([change("store.ts", undefined, code)], {});
    assert.doesNotMatch(prompts[0].user, /Sites to check/, declaration);
  }
});

test("ordinary changes, full keys, test fixtures and ignored or removed code need no focused section", async () => {
  const { prompts } = await replay(
    [
      change("drop.sql", undefined, "DROP TABLE obsolete;"),
      change(
        "cache.tsx",
        undefined,
        refresh.replace("stringify(layout)", "stringify([address, layout])"),
      ),
      change(
        "visitor.ts",
        undefined,
        "if (ts.isForOfStatement(item)) visit(item);",
      ),
      change("log.ts", undefined, "const ok = record.updated_at >= now;"),
      change("notes.md", undefined, cleanup),
      change("maintenance.ts", cleanup, "run();"),
      change("tests/job.mjs", undefined, cleanup),
      change("example.ts", undefined, "// sql('DROP DATABASE ' + name);"),
      change("dist/store.ts", undefined, ordering),
    ],
    {},
  );
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0].user, /Sites to check/);
  assert.doesNotMatch(prompts[0].system, /Check every listed site/);
});

test("the check list is bounded by kind, excludes masked lines and never promotes paths to instructions", async () => {
  const { prompts } = await replay(
    [
      ...Array.from({ length: 12 }, (_, i) =>
        change("untrusted" + i + ".js", undefined, cleanup),
      ),
      change(
        "redacted.js",
        undefined,
        "const password = 'fictional-value'; sql('DROP DATABASE ' + name);",
      ),
      change("untrusted.ts", undefined, binding),
    ],
    {},
  );
  assert.doesNotMatch(prompts[0].system, /untrusted\d+\.js|untrusted\.ts/);
  assert.doesNotMatch(prompts[0].user, /fictional-value/);
  const checks = sites(prompts[0].user);
  assert.equal(checks.filter((c) => c.kind === "cleanup").length, 3);
  assert.ok(checks.some((c) => c.kind === "binding"));
  assert.ok(!checks.some((c) => c.path === "redacted.js"));
});

test("focused and general proposals share one independent verification, with no unverified findings or evidence in the summary", async () => {
  const path = "job.mjs";
  const a = {
    path,
    line: 3,
    severity: "high",
    title: "Unrelated resource can be removed",
    body: "Also selects archived resources",
    fix: "",
  };
  const b = { ...a, line: 1, title: "Unbounded query", severity: "medium" };
  const privateText = "discovery evidence only";
  for (const confirm of [true, false]) {
    const { result, prompts, findings } = await replay(
      [change(path, undefined, cleanup)],
      {},
      async (system, user, _state, kinds) => {
        const verifying = system.includes("Verification pass");
        if (verifying) {
          assert.equal(kinds, undefined);
          assert.doesNotMatch(
            user,
            /discovery evidence only|Sites to check|"line":99/,
          );
          assert.deepEqual(
            JSON.parse(user.split("Proposals to check (untrusted data):\n")[1]),
            [a, b],
          );
        } else {
          assert.deepEqual(kinds, ["cleanup"]);
        }
        const response = verifying
          ? { summary: "After verification", findings: confirm ? [a] : [] }
          : {
              summary: "First pass",
              findings: [b],
              cleanup: {
                evidence: privateText,
                findings: [a, b, { ...a, line: 99 }],
              },
            };
        return {
          ...cleanAnswer(response, kinds),
          inputTokens: 1,
          outputTokens: 1,
        };
      },
    );
    assert.equal(prompts.length, 2);
    assert.equal(result.summary, "After verification");
    assert.deepEqual(
      findings.map((f) => f.title),
      confirm ? [a.title] : [],
    );
    assert.deepEqual(result.coverage.gaps, ["Unanchored proposals withheld"]);
    assert.ok(!JSON.stringify(result).includes(privateText));
  }
});
