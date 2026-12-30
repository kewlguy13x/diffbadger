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

test("refresh guard gets masked target read and write excerpts outside the patch and the first eight paths", async () => {
  const path = "edit.tsx";
  const old = [
    "const read = () => fetch(address);",
    "const password = 'fictional-value';",
    ...Array(14).fill("// unchanged"),
    "useEffect(reload, [address, layout]);",
    ...Array(18).fill("// unchanged"),
    "const write = () => fetch(address, {method:'PATCH'});",
  ].join("\n");
  const { prompts, reads } = await replay(
    [
      ...Array.from({ length: 10 }, (_, i) =>
        change(i + ".ts", undefined, "export const v = 1;"),
      ),
      change(
        path,
        old,
        old.replace("useEffect(reload, [address, layout]);", refresh),
      ),
    ],
    { [path]: old },
  );
  assert.deepEqual(reads, [path]);
  const { user, system } = prompts[0];
  assert.match(user, /const read =/);
  assert.match(user, /const write =/);
  assert.doesNotMatch(user, /fictional-value/);
  assert.doesNotMatch(
    system,
    /const read|const write|edit\.tsx|fictional-value/,
  );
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
