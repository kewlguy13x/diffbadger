import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSettingsFile, settingsYaml } from "../src/server/settingsFile.ts";
import {
  defaultSettings,
  fileBaseSettings,
  settingsFromFile,
  type Settings,
} from "../src/shared/types.ts";

test("a settings file fills what it leaves out with the defaults", () => {
  // Empty, or only comments: every default, with no files or bots to skip.
  for (const text of ["", "# nothing yet\n"]) {
    const r = parseSettingsFile(text);
    assert.ok(r.ok);
    assert.deepEqual(r.settings, fileBaseSettings());
    assert.deepEqual(r.settings.ignorePaths, []);
    assert.equal(r.settings.skipBots, false);
  }
  const r = parseSettingsFile(
    [
      "minSeverity: high",
      "ignorePaths:",
      '  - "src/generated/**"  # protobuf output',
      "largePr:",
      "  maxLines: 800",
    ].join("\n"),
  );
  assert.ok(r.ok);
  assert.equal(r.settings.minSeverity, "high");
  assert.deepEqual(r.settings.ignorePaths, ["src/generated/**"]);
  // largePr may set only some of its fields.
  assert.deepEqual(r.settings.largePr, {
    ...defaultSettings().largePr,
    maxLines: 800,
  });
  assert.equal(r.settings.commentMode, defaultSettings().commentMode);
});

test("a settings file with mistakes says what is wrong", () => {
  const cases: [string, RegExp][] = [
    ["minSeverty: high", /minSeverty/],
    ["minSeverity: urgent", /minSeverity/],
    ["maxComments: 500", /maxComments/],
    ["largePr:\n  lines: 10", /largePr/],
    ["ignorePaths: [a, b", /./],
    ["- minSeverity: high", /list settings by name/],
    ["just some text", /list settings by name/],
  ];
  for (const [text, error] of cases) {
    const r = parseSettingsFile(text);
    assert.equal(r.ok, false, text);
    if (!r.ok) assert.match(r.error, error, text);
  }
  const big = parseSettingsFile("# " + "x".repeat(70 * 1024));
  assert.equal(big.ok, false);
});

test("exported settings read back as the same settings", () => {
  // At the defaults, the file holds only comments.
  const plain = settingsYaml(fileBaseSettings());
  assert.ok(plain.split("\n").every((l) => l === "" || l.startsWith("#")));
  assert.deepEqual(
    (parseSettingsFile(plain) as { settings: Settings }).settings,
    fileBaseSettings(),
  );

  const custom: Settings = settingsFromFile({
    optInLabel: "review",
    githubReviewApprover: "octocat",
    drafts: "review",
    branches: ["main", "release/*"],
    settleMinutes: 0,
    ignorePaths: ["package-lock.json", "*.snap"],
    skipBots: true,
    bots: ["dependabot[bot]"],
    largePr: { enabled: true, maxLines: 500, action: "skip" },
    skipLabel: "no-review",
    commentMode: "inline",
    minSeverity: "low",
    suggestFixes: true,
  });
  const text = settingsYaml(custom);
  assert.match(text, /# Triggers\n/);
  assert.match(text, /# Skipping\n/);
  assert.match(text, /# Comments\n/);
  // Settings at their default are left out.
  assert.doesNotMatch(text, /maxComments/);
  const back = parseSettingsFile(text);
  assert.ok(back.ok);
  assert.deepEqual(back.settings, custom);
});

test("the example settings file lists every setting at its default", () => {
  const text = readFileSync(
    new URL("../diffbadger.example.yml", import.meta.url),
    "utf8",
  );
  const r = parseSettingsFile(text);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.deepEqual(r.settings, fileBaseSettings());
  // Every setting appears, so the example doubles as the full list.
  for (const key of Object.keys(fileBaseSettings()))
    assert.match(text, new RegExp(`^${key}:`, "m"), key);
});
