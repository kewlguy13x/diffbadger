import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/server/config.ts";

test("numbers from the environment must be whole and in range", () => {
  const config = loadConfig({});
  assert.equal(config.port, 3000);
  assert.equal(config.maxDiffChars, 200_000);
  assert.equal(config.pollSeconds, 300);
  assert.equal(loadConfig({ DIFFBADGER_WEBHOOKS: "off" }).pollSeconds, 60);
  assert.equal(loadConfig({ PORT: "8080" }).port, 8080);
  for (const [name, value] of [
    ["PORT", "0"],
    ["PORT", "70000"],
    ["PORT", "80a"],
    ["DIFFBADGER_MAX_DIFF_CHARS", "0"],
    ["DIFFBADGER_MAX_DIFF_CHARS", "1500.5"],
    ["DIFFBADGER_POLL_SECONDS", "1"],
  ])
    assert.throws(() => loadConfig({ [name]: value }), new RegExp(name));
});
