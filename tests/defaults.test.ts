import test from "node:test";
import assert from "node:assert/strict";
import { presentBots, presentIgnores } from "../src/server/defaults.ts";

test("presentIgnores keeps only the common patterns a file matches", () => {
  assert.deepEqual(presentIgnores([]), []);
  assert.deepEqual(presentIgnores(["src/app.ts", "README.md"]), []);
  assert.deepEqual(
    presentIgnores([
      "package-lock.json",
      "web/yarn.lock",
      "src/__snapshots__/app.test.ts.snap",
      "src/api/generated/client.ts",
      "public/vendor.min.js",
    ]),
    ["*.lock", "package-lock.json", "*.min.js", "*.snap", "**/generated/**"],
  );
  // Build output that is committed counts too.
  assert.deepEqual(presentIgnores(["dist/index.js"]), ["dist/**"]);
});

test("presentBots keeps bots with a config file or a recent pull request", () => {
  assert.deepEqual(presentBots([], []), []);
  assert.deepEqual(presentBots([".github/dependabot.yml"], []), [
    "dependabot[bot]",
  ]);
  assert.deepEqual(presentBots([".github/renovate.json5"], []), [
    "renovate[bot]",
  ]);
  // Dependabot security updates need no config file.
  assert.deepEqual(presentBots([], ["dependabot[bot]"]), ["dependabot[bot]"]);
  // Other bots are never added on their own: their pull requests may need review.
  assert.deepEqual(presentBots([], ["github-actions[bot]"]), []);
  // A config file somewhere else does not count.
  assert.deepEqual(presentBots(["docs/renovate.json"], []), []);
});

test("generated-file suggestions retain hand-written manifests, tests and type declarations", () => {
  assert.deepEqual(
    presentIgnores([
      "package.json",
      "check.test.ts",
      "src/types.d.ts",
      "api/client.generated.ts",
      "lib/main.min.css",
      "schema.pb.go",
      "coverage/index.html",
    ]),
    ["*.generated.*", "*.min.css", "*.pb.go", "coverage/**"],
  );
});
