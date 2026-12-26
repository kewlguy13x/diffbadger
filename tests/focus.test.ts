import { test } from "node:test";
import assert from "node:assert/strict";
import { focus } from "../src/server/focus.ts";
import { evidenceReader } from "../src/server/evidence.ts";
import { planBatches } from "../src/server/review.ts";
import { defaultSettings } from "../src/shared/types.ts";
import { change } from "./fakes/analysis.ts";
import { countChanges } from "../src/server/gates.ts";

test("path sections select trusted instructions independently for each batch", () => {
  const rules = {
    path: "DIFFBADGER.md",
    role: "instructions" as const,
    status: "found" as const,
    imports: [],
    text: [
      "Global",
      "## Paths `src/{api,hosts}/**` `core.ts`",
      "Check adapters",
      "Compare with `other.ts`",
      "## Paths `ui/**`",
      "Check layout",
      "## Everywhere",
      "Shared",
    ].join("\n"),
  };
  const host = focus([rules], ["src/hosts/github.ts"]);
  assert.match(host.selected[0].text, /Check adapters/);
  assert.doesNotMatch(host.selected[0].text, /layout/);
  assert.deepEqual(
    [...host.comparisons.get("other.ts")!],
    ["src/hosts/github.ts"],
  );
  const web = focus([rules], ["ui/main.ts"]);
  assert.match(web.selected[0].text, /Global[\s\S]*layout[\s\S]*Shared/);
  assert.equal(web.comparisons.size, 0);
  assert.doesNotMatch(web.selected[0].text, /adapters/);
  assert.equal(
    focus([{ ...rules, role: "context" }], ["core.ts"]).comparisons.size,
    0,
  );
});

test("read-only companion samples respect bounds, masking, ignored and sensitive paths", async () => {
  const { batches } = planBatches(
    [change("api.ts", undefined, "export function amount() {return 1}")],
    defaultSettings(),
    4000,
  );
  let active = 0,
    peak = 0;
  const reads: string[] = [];
  const read = evidenceReader(
    {
      listFiles: async () => Array.from({ length: 18 }, (_, i) => i + ".ts"),
      async readFile(_, revision, path) {
        reads.push(revision + "/" + path);
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return {
          sha: revision,
          content:
            path === "other.ts"
              ? 'const password = "example-only";\nfunction amount(){return 2}'
              : "unrelated",
        };
      },
    },
    {
      connectionId: "a",
      externalId: "b",
      name: "example",
      extra: {},
      defaultBranch: "main",
    },
    "base",
    ["ignore.ts"],
    new Set(["api.ts"]),
    { sha: "head", files: async () => [] },
  );
  const result = await read(
    batches[0],
    new Map(
      [
        "other.ts",
        "ignore.ts",
        "secrets.ts",
        "../outside.ts",
        ".hidden/file.ts",
      ].map((p) => [p, new Set(["api.ts"])]),
    ),
  );
  assert.deepEqual(
    reads.filter((r) => r.startsWith("head/")),
    ["head/other.ts"],
  );
  assert.equal(peak, 3);
  assert.equal(reads.length, 12);
  assert.deepEqual(result.dependencies.get("api.ts"), ["other.ts"]);
  assert.match(result.excerpts.join(""), /return 2/);
  assert.doesNotMatch(result.excerpts.join(""), /example-only/);
});

test("a renamed file is excluded from sizing if either path is ignored", () => {
  const file = {
    ...change("new.ts", "old", "new"),
    previousPath: "old.ts",
    status: "renamed" as const,
  };
  for (const path of ["old.ts", "new.ts"])
    assert.equal(
      countChanges([file], (p) => p === path),
      0,
    );
});

test("companions stay unread when the rename listing is incomplete or fails", async () => {
  const { batches } = planBatches(
    [change("api.ts", undefined, "export const amount = 1;")],
    defaultSettings(),
    4000,
  );
  for (const files of [
    async () => undefined,
    async () => {
      throw Error("listing unavailable");
    },
  ]) {
    const reads: string[] = [];
    const read = evidenceReader(
      {
        listFiles: async () => [],
        readFile: async (_, __, path) => {
          reads.push(path);
          return null;
        },
      },
      {
        connectionId: "a",
        externalId: "b",
        name: "example",
        extra: {},
        defaultBranch: "main",
      },
      "base",
      ["generated/**"],
      new Set(["api.ts"]),
      { sha: "head", files },
    );
    const result = await read(
      batches[0],
      new Map([["other.ts", new Set(["api.ts"])]]),
    );
    assert.equal(result.unavailable, true);
    assert.deepEqual(reads, []);
  }
});
