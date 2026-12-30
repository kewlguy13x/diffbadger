import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, mask, validateFixes } from "../src/server/insights.ts";
import { inlineBody, planBatches } from "../src/server/review.ts";
import { defaultSettings, type Finding } from "../src/shared/types.ts";
const settings = { ...defaultSettings(), suggestFixes: true };
const file = (path: string, line = "value") => ({
  path,
  status: "modified" as const,
  additions: 1,
  deletions: 0,
  patch: "@@ -0,0 +1 @@\n+" + line,
});
test("risk hints use added lines, respect ignores and never repeat credential values", () => {
  const files = [
    "DROP TABLE data",
    "authorize(user)",
    "it.skip()",
    "rm -rf dir",
    'password="example-only"',
  ].map((l) => file("src/a.ts", l));
  files.push(
    ...[
      "package.json",
      ".github/workflows/test.yml",
      "main.tf",
      "dist/generated.ts",
    ].map((p) => file(p)),
  );
  const hints = inspect(files, settings);
  assert.equal(hints.signals.length, 8);
  assert.equal(hints.testGap, true);
  assert.equal(inspect([...files, file("a.test.ts")], settings).testGap, false);
  assert.doesNotMatch(
    JSON.stringify(hints) + mask(files[4].patch),
    /example-only/,
  );
});
test("a production name ending in test cannot fill the test gap", () => {
  const files = [file("src/latest.ts"), file("contest.js")];
  assert.equal(inspect(files, settings).testGap, true);
  for (const path of [
    "test.ts",
    "billing.test.ts",
    "job_test.py",
    "OrderTest.java",
    "OrderTests.cs",
  ]) {
    assert.equal(
      inspect([...files, file(path)], settings).testGap,
      false,
      path,
    );
  }
});

test("only agreed replacements anchored to exact source become native suggestions", async () => {
  const plan = planBatches([file("a.ts")], settings, 1000).batches[0];
  for (const [fix, head, allowed] of [
    ["ok", "value", true],
    ["ok", "changed", false],
    ["ok\nother", "value", false],
    ["value", "value", false],
  ] as const) {
    const f: Finding = {
      applicable: true,
      path: "a.ts",
      line: 1,
      severity: "high",
      title: "title",
      body: "\x60\x60\x60suggestion\nbad",
      fix,
      posted: "inline",
    };
    await validateFixes([f], plan, async () => head);
    assert.equal(
      inlineBody(f, settings).includes("\x60\x60\x60suggestion"),
      allowed,
    );
  }
});

test("mask multi-line key payloads before batching without losing diff positions", () => {
  const lines = [
    "+-----BEGIN PRIVATE KEY-----",
    "+synthetic-payload",
    "+-----END PRIVATE KEY-----",
    "+ordinary",
  ];
  assert.deepEqual(mask(lines.join("\n")).split("\n"), [
    ...Array(3).fill("+[credential redacted]"),
    "+ordinary",
  ]);
});

test("a key block that a hunk ends early keeps the next hunk header and its code", () => {
  const patch = [
    "@@ -1,2 +1,2 @@",
    "+-----BEGIN PRIVATE KEY-----",
    "+synthetic-payload",
    "@@ -40,2 +40,2 @@ function next() {",
    "+const ordinary = 1;",
  ].join("\n");
  assert.deepEqual(mask(patch).split("\n"), [
    "@@ -1,2 +1,2 @@",
    "+[credential redacted]",
    "+[credential redacted]",
    "@@ -40,2 +40,2 @@ function next() {",
    "+const ordinary = 1;",
  ]);
  // Function context after a header is masked, the header itself is kept.
  assert.equal(
    mask('@@ -1 +1 @@ const password = "example-only-1"'),
    "@@ -1 +1 @@ [credential redacted]",
  );
});

test("a key edited in two hunks stays masked in the second, which has no BEGIN line", () => {
  const patch = [
    "@@ -1,4 +1,4 @@",
    " -----BEGIN PRIVATE KEY-----",
    "-synthetic-payload-one",
    "+synthetic-payload-two",
    " synthetic-payload-three",
    "@@ -9,4 +9,4 @@",
    " synthetic-payload-nine",
    "-synthetic-payload-ten",
    "+synthetic+payload/eleven==",
    " -----END PRIVATE KEY-----",
    " const after = true;",
  ].join("\n");
  assert.deepEqual(mask(patch).split("\n"), [
    "@@ -1,4 +1,4 @@",
    " [credential redacted]",
    "-[credential redacted]",
    "+[credential redacted]",
    " [credential redacted]",
    "@@ -9,4 +9,4 @@",
    " [credential redacted]",
    "-[credential redacted]",
    "+[credential redacted]",
    " [credential redacted]",
    " const after = true;",
  ]);
});

test("credentials in env files, YAML and known token formats are masked, ordinary code is not", () => {
  const secret = [
    "+AWS_SECRET_ACCESS_KEY=example0example0example0",
    "+DB_PASSWORD=hunter22hunter",
    "+  password: s3cretvalue99",
    "+export API_KEY=abc123def456ghi",
    '+client_secret = "example-only-2"',
    "+key = sk_live_" + "0".repeat(24),
    "+slack = xoxb-" + "1".repeat(20),
    "+maps = AIza" + "A".repeat(35),
  ];
  for (const line of secret)
    assert.equal(mask(line), "+[credential redacted]", line);
  const plain = [
    "+password: process.env.DB_PASSWORD",
    "+  secret: someVariableName",
    "+const apiKey = config.get(name);",
    "+type User = { password: string };",
    "+secretary = 12345678",
  ];
  for (const line of plain) assert.equal(mask(line), line, line);
});

test("in source files an unquoted value is a name, not a secret", () => {
  const names = [
    "+secret = secret_v2",
    "+secret_key = SECRET_KEY_ENV1",
    "+ACCESS_TOKEN = TOKEN_PREFIX_V2",
  ];
  for (const line of names) {
    assert.equal(mask(line, "app/settings.py"), line, line);
    // The same line in an env file or with no path is still masked.
    assert.equal(mask(line, ".env"), "+[credential redacted]", line);
    assert.equal(mask(line), "+[credential redacted]", line);
  }
  for (const line of [
    '+client_secret = "example-only-2"',
    "+key = sk_live_" + "0".repeat(24),
  ])
    assert.equal(mask(line, "app/settings.py"), "+[credential redacted]", line);
});

test("a tab-indented replacement can still become a native suggestion", async () => {
  const plan = planBatches([file("a.go", "\tvalue")], settings, 1000)
    .batches[0];
  const f: Finding = {
    applicable: true,
    path: "a.go",
    line: 1,
    severity: "high",
    title: "title",
    body: "body",
    fix: "\tother",
    posted: "inline",
  };
  await validateFixes([f], plan, async () => "\tvalue");
  assert.equal(f.applicable, true);
});

test("masking stays linear on long crafted lines", () => {
  const n = 200_000;
  for (const line of [
    "a-".repeat(n / 2),
    "a_".repeat(n / 2),
    "x_api_key_".repeat(n / 10),
    "password=" + "a1".repeat(n / 2),
    "password:".repeat(n / 9),
    "api_key:".repeat(n / 8),
    "password=".repeat(n / 9) + "1!",
    "password=aaaaaaa1 ".repeat(n / 18) + "!",
    "password=aaaaaaa1" + " ".repeat(n) + "!",
  ]) {
    const started = Date.now();
    mask("+" + line);
    mask("+" + line, "src/app.ts");
    assert.ok(Date.now() - started < 500, line.slice(0, 20));
  }
  // Several names in one run are still read, up to the last one.
  for (const line of [
    "password=secret=hunter22hunter",
    "a.password:b1 secret: hunter22hunter # note",
    "password:api_key=hunter22hunter",
  ])
    assert.equal(mask("+" + line), "+[credential redacted]", line);
  // The value needs a digit of its own, eight characters and the line's end.
  for (const line of [
    "password=1:secret=abcdefghij",
    "password=short1",
    "password=hunter22hunter and more",
  ])
    assert.equal(mask("+" + line), "+" + line);
  // The bounded prefix still finds names inside longer ones.
  assert.equal(
    mask("+MY_APP_DB_PASSWORD=hunter22hunter"),
    "+[credential redacted]",
  );
});
