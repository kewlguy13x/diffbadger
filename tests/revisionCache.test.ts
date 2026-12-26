import { test } from "node:test";
import assert from "node:assert/strict";
import { revisionCache } from "../src/server/revisionCache.ts";
import { reviewTimer } from "../src/server/metrics.ts";
import type { PathList } from "../src/server/hosts/types.ts";

test("tree and instruction reads share immutable revisions only and never retain failures", async () => {
  const cache = revisionCache();
  const ref = {
    name: "example",
    connectionId: "a",
    externalId: "b",
    defaultBranch: "main",
    extra: {},
  };
  const sha = "1".repeat(40);
  const { metrics } = reviewTimer(1200, 100, 1100);
  assert.equal(metrics.settleMs, 1000);
  assert.equal(metrics.queueMs, 100);
  let reads = 0,
    trees = 0;
  const host = {
    async listFiles(): Promise<PathList> {
      if (++trees === 1) throw Error("unavailable");
      const paths: PathList = ["a"];
      if (trees === 2) paths.truncated = true;
      return paths;
    },
    async readFile() {
      return { content: String(++reads), sha };
    },
  };
  const first = cache(host, ref, sha, metrics);
  await assert.rejects(first.listFiles(), /unavailable/);
  await first.listFiles();
  await Promise.all([first.listFiles(), first.listFiles()]);
  await first.listFiles();
  assert.equal(trees, 3);
  await Promise.all([first.instruction("rules"), first.instruction("rules")]);
  assert.equal(
    (await cache(host, ref, sha, metrics).instruction("rules"))?.content,
    "1",
  );
  await cache(host, { ...ref, externalId: "other" }, sha, metrics).instruction(
    "rules",
  );
  await cache(host, ref, "2".repeat(40), metrics).instruction("rules");
  await cache(host, ref, "main", metrics).instruction("rules");
  await cache(host, ref, "main", metrics).instruction("rules");
  assert.equal(reads, 5);
  assert.equal(metrics.hits, 4);
  assert.equal(metrics.misses, 6);
  const tiny = revisionCache(1)(host, ref, sha, metrics);
  await tiny.instruction("big");
  await tiny.instruction("big");
  assert.equal(reads, 7);
});
