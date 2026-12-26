import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { headCommit } from "../src/release/commit.ts";
import { versionLabel } from "../src/server/config.ts";

test("only development versions name their commit", () => {
  assert.equal(versionLabel("0.1.0", "abc1234"), "0.1.0");
  assert.equal(versionLabel("0.2.0-dev", "abc1234"), "0.2.0-dev (abc1234)");
  assert.equal(versionLabel("0.2.0-dev", ""), "0.2.0-dev");
});

test("the commit is read from a branch, packed refs or a detached checkout", (t) => {
  const root = mkdtempSync(join(tmpdir(), "diffbadger-commit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = (c: string) => c.repeat(40);
  const put = (path: string, text: string) =>
    writeFileSync(join(root, ".git", path), text);
  assert.equal(headCommit(root), "", "no Git checkout");
  mkdirSync(join(root, ".git/refs/heads"), { recursive: true });
  put("HEAD", "ref: refs/heads/main\n");
  assert.equal(headCommit(root), "", "no commit yet");
  put(
    "packed-refs",
    `# pack-refs\n${id("a")} refs/remotes/origin/main\n${id("b")} refs/heads/main\n`,
  );
  assert.equal(headCommit(root), "bbbbbbb");
  put("refs/heads/main", id("c") + "\n");
  assert.equal(headCommit(root), "ccccccc");
  put("HEAD", id("d") + "\n");
  assert.equal(headCommit(root), "ddddddd");
});
