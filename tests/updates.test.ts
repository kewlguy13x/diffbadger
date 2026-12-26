import assert from "node:assert/strict";
import test from "node:test";
import { fetchLatestRelease, isNewer } from "../src/server/updates.ts";

test("a release is compared by number, and a development version comes before its release", () => {
  for (const [release, running, newer] of [
    ["0.1.2", "0.1.1", true],
    ["0.1.10", "0.1.9", true],
    ["1.0.0", "0.9.9", true],
    ["0.1.1", "0.1.1", false],
    ["0.1.1", "0.2.0", false],
    ["0.1.1", "0.2.0-dev (abc1234)", false],
    ["0.2.0", "0.2.0-dev (abc1234)", true],
    ["0.2.0", "0.2.0-dev", true],
    ["0.2.1", "0.2.0-dev", true],
    ["nonsense", "0.1.1", false],
    ["0.1.2", "", false],
  ] as const)
    assert.equal(isNewer(release, running), newer, `${release} > ${running}`);
});

test("only a plain version number is taken from the answer", async (t) => {
  let answer: () => Response = () => Response.json({ tag_name: "v1.2.3" });
  const get = t.mock.method(globalThis, "fetch", async () => answer());
  assert.equal(await fetchLatestRelease("https://example.invalid"), "1.2.3");
  // Nothing about this install goes out with the request.
  const headers = (get.mock.calls[0].arguments[1] as RequestInit).headers;
  assert.deepEqual(headers, {
    accept: "application/vnd.github+json",
    "user-agent": "diffbadger",
  });
  for (const bad of [
    () => Response.json({ tag_name: "v1.2.3/../../evil" }),
    () => Response.json({ tag_name: "nightly" }),
    () => Response.json({}),
    () => Response.json(null),
    () => new Response("<html>"),
    () => Response.json({ message: "Not Found" }, { status: 404 }),
  ]) {
    answer = bad;
    await assert.rejects(fetchLatestRelease("https://example.invalid"));
  }
});
