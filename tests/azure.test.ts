import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
  createAzureClient,
  parseAzureWebhook,
} from "../src/server/hosts/azure.ts";
import { HostError } from "../src/server/hosts/shared.ts";
import { SUMMARY_MARKER, type HostEvent } from "../src/server/hosts/types.ts";
import { startFakeAzure, type FakeAzureOptions } from "./fakes/azure.ts";

const SECRET = "hook-secret-for-tests";
const DEV = { uniqueName: "dev@example.com", displayName: "Dev Person" };
const BUILD = {
  uniqueName: "Build\\3f1c2a77-0000-4b5e-9f00-1234567890ab",
  displayName: "Project Collection Build Service (fake-org)",
};

const lines = (count: number, prefix = "line") =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\n") +
  "\n";

async function setup(t: TestContext, options: FakeAzureOptions = {}) {
  const fake = await startFakeAzure(options);
  t.after(() => fake.close());
  const seeded = fake.createRepo({
    project: "Platform",
    name: "api",
    files: {
      "README.md": "# api\n",
      "AGENTS.md": "root rules\n",
      "src/app.ts": lines(20),
      "src/server/AGENTS.md": "server rules\n",
      "src/server/main.ts": "main\n",
      "docs/guide.md": "guide\n",
      "logo.png": "PNG\0\x01\x02",
      "old/name.ts": "export const kept = 1;\n",
    },
  });
  fake.createRepo({ project: "Tools", name: "cli", defaultBranch: "trunk" });
  const client = createAzureClient({
    connectionId: "conn-1",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat: fake.pat },
  });
  const repo = (await client.listRepos()).find(
    (r) => r.externalId === seeded.id,
  )!;
  return { fake, client, repo, seeded };
}

// Records parsed events without their delivery IDs, which are random.
async function startReceiver(t: TestContext, connectionId = "conn-1") {
  const events: (HostEvent | null)[] = [];
  const deliveryIds: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    try {
      const event = parseAzureWebhook(
        req.headers,
        Buffer.concat(chunks),
        SECRET,
        connectionId,
      );
      if (event?.deliveryId) deliveryIds.push(event.deliveryId);
      if (event) delete event.deliveryId;
      if (event?.kind === "comment") delete event.createdAt;
      events.push(event);
      res.writeHead(200).end();
    } catch {
      res.writeHead(401).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/azure`,
    events,
    deliveryIds,
  };
}

test("a bad PAT gets 203 from the host and a clean HostError from the adapter", async (t) => {
  const { fake } = await setup(t);
  const raw = await fetch(
    `${fake.orgUrl}/_apis/git/repositories?api-version=7.1`,
    {
      headers: {
        authorization: "Basic " + Buffer.from(":wrong").toString("base64"),
      },
    },
  );
  assert.equal(raw.status, 203);
  assert.match(await raw.text(), /Sign In/);

  const pat = "definitely-wrong-pat-value";
  const client = createAzureClient({
    connectionId: "c",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat },
  });
  await assert.rejects(client.listRepos(), (error: unknown) => {
    assert.ok(error instanceof HostError);
    assert.equal(error.status, 401);
    assert.equal(error.message, "Azure DevOps rejected the access token");
    assert.ok(!error.message.includes(pat));
    return true;
  });
});

test("listRepos maps repositories across projects", async (t) => {
  const { client, repo, seeded } = await setup(t);
  const repos = await client.listRepos();
  assert.deepEqual(
    repos.map((r) => [r.name, r.defaultBranch]),
    [
      ["fake-org/Platform/api", "main"],
      ["fake-org/Tools/cli", "trunk"],
    ],
  );
  assert.deepEqual(repo.extra, {
    project: "Platform",
    projectId: seeded.project.id,
  });
  assert.equal(repo.connectionId, "conn-1");
});

test("listOpenPulls and getPull map pull request facts", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const first = await fake.openPull({
    repo: seeded.id,
    title: "Add retries",
    description: "Retries the client",
    author: DEV,
    sourceBranch: "feature/retries",
    isDraft: true,
    labels: ["needs-review", "backend"],
    files: { "src/app.ts": lines(21) },
  });
  fake.removeLabel(first, "backend");
  const second = await fake.openPull({
    repo: seeded.id,
    title: "Bump deps",
    author: BUILD,
    sourceBranch: "deps",
    files: { "README.md": "# api!\n" },
  });
  const closed = await fake.openPull({
    repo: seeded.id,
    title: "Old",
    sourceBranch: "old",
    files: { "docs/guide.md": "x\n" },
  });
  await fake.abandon(closed);

  const open = await client.listOpenPulls(repo);
  assert.deepEqual(open.map((p) => p.number).sort(), [first, second]);

  const pull = await client.getPull(repo, first);
  assert.equal(pull.title, "Add retries");
  assert.equal(pull.body, "Retries the client");
  assert.equal(pull.author, "dev@example.com");
  assert.equal(pull.authorIsBot, false);
  assert.equal(pull.draft, true);
  assert.equal(pull.state, "open");
  assert.deepEqual(pull.labels, ["needs-review"]);
  assert.equal(pull.sourceBranch, "feature/retries");
  assert.equal(pull.targetBranch, "main");
  assert.equal(pull.headSha, fake.head(first));
  assert.equal(pull.baseSha, seeded.branches.get("main"));
  assert.equal(
    pull.url,
    `${fake.orgUrl}/Platform/_git/api/pullrequest/${first}`,
  );

  assert.equal((await client.getPull(repo, second)).authorIsBot, true);
  assert.equal((await client.getPull(repo, closed)).state, "closed");
});

test("listChanges returns the full diff across pages with binary, rename and delete", async (t) => {
  const { fake, client, repo, seeded } = await setup(t, { pageSize: 3 });
  const edited = lines(20).replace("line 10\n", "line ten\n");
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Many changes",
    sourceBranch: "many",
    files: {
      "src/app.ts": edited,
      "new/dir/added.ts": "a\nb\n",
      "logo.png": "PNG\0\x09",
      "docs/guide.md": null,
      "old/name.ts": null,
      "moved/name.ts": "export const kept = 1;\n",
      "README.md": "# api\nmore\n",
    },
  });
  const changes = await client.listChanges(
    repo,
    await client.getPull(repo, pr),
  );
  assert.equal(changes.incremental, false);
  assert.equal(changes.forcePushed, false);
  const byPath = new Map(changes.files.map((f) => [f.path, f]));
  // 7 files plus 2 folder entries exceed three pages of 3; folders are dropped.
  assert.deepEqual([...byPath.keys()].sort(), [
    "README.md",
    "docs/guide.md",
    "logo.png",
    "moved/name.ts",
    "new/dir/added.ts",
    "src/app.ts",
  ]);

  const app = byPath.get("src/app.ts")!;
  assert.equal(app.status, "modified");
  assert.equal(app.additions, 1);
  assert.equal(app.deletions, 1);
  assert.equal(
    app.patch,
    "@@ -7,7 +7,7 @@\n line 7\n line 8\n line 9\n-line 10\n+line ten\n line 11\n line 12\n line 13",
  );

  const added = byPath.get("new/dir/added.ts")!;
  assert.equal(added.status, "added");
  assert.equal(added.patch, "@@ -0,0 +1,2 @@\n+a\n+b");
  assert.equal(added.additions, 2);

  const removed = byPath.get("docs/guide.md")!;
  assert.equal(removed.status, "removed");
  assert.equal(removed.patch, "@@ -1,1 +0,0 @@\n-guide");

  const logo = byPath.get("logo.png")!;
  assert.equal(logo.binary, true);
  assert.equal(logo.patch, undefined);

  const moved = byPath.get("moved/name.ts")!;
  assert.equal(moved.status, "renamed");
  assert.equal(moved.previousPath, "old/name.ts");
  assert.equal(moved.patch, undefined);
  assert.equal(moved.additions + moved.deletions, 0);
});

test("listChanges since a commit is incremental, and a force push falls back to the full diff", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Work",
    sourceBranch: "work",
    files: { "README.md": "# api\nv1\n", "docs/guide.md": "guide v1\n" },
  });
  const firstHead = fake.head(pr);
  await fake.push(pr, { files: { "docs/guide.md": "guide v2\n" } });

  const incremental = await client.listChanges(
    repo,
    await client.getPull(repo, pr),
    firstHead,
  );
  assert.equal(incremental.incremental, true);
  assert.equal(incremental.forcePushed, false);
  assert.equal(incremental.files.length, 1);
  assert.equal(incremental.files[0].path, "docs/guide.md");
  assert.equal(
    incremental.files[0].patch,
    "@@ -1,1 +1,1 @@\n-guide v1\n+guide v2",
  );

  const secondHead = fake.head(pr);
  await fake.push(pr, {
    files: { "src/server/main.ts": "rewritten\n" },
    force: true,
  });
  const forced = await client.listChanges(
    repo,
    await client.getPull(repo, pr),
    secondHead,
  );
  assert.equal(forced.incremental, false);
  assert.equal(forced.forcePushed, true);
  assert.deepEqual(forced.files.map((f) => f.path).sort(), [
    "README.md",
    "docs/guide.md",
    "src/server/main.ts",
  ]);

  const unknown = await client.listChanges(
    repo,
    await client.getPull(repo, pr),
    "f".repeat(40),
  );
  assert.equal(unknown.forcePushed, true);
});

test("incremental changes after an updated branch keep only the pull request's files", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Work",
    sourceBranch: "work",
    files: { "README.md": "# api\nv1\n" },
  });
  const firstHead = fake.head(pr);
  fake.setFile(seeded.id, "main", "docs/guide.md", "changed on main\n");
  await fake.mergeTarget(pr);
  await fake.push(pr, { files: { "src/server/main.ts": "edited\n" } });

  const changes = await client.listChanges(
    repo,
    await client.getPull(repo, pr),
    firstHead,
  );
  assert.equal(changes.incremental, true);
  assert.deepEqual(
    changes.files.map((f) => f.path),
    ["src/server/main.ts"],
  );
});

test("a file both the target branch and the pull request changed keeps only the pull request's lines", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Work",
    sourceBranch: "work",
    files: { "README.md": "# api\nv1\n" },
  });
  const firstHead = fake.head(pr);
  fake.setFile(seeded.id, "main", "README.md", "# api\nv1\nfrom main\n");
  await fake.mergeTarget(pr);
  await fake.push(pr, {
    files: { "README.md": "# api\nv1\nfrom main\npr2\n" },
  });

  const changes = await client.listChanges(
    repo,
    await client.getPull(repo, pr),
    firstHead,
  );
  assert.equal(changes.incremental, true);
  const shared = changes.files.find((f) => f.path === "README.md");
  assert.ok(shared?.patch?.includes("+pr2"));
  assert.ok(!shared?.patch?.includes("+from main"));
});

test("listChanges skips reading files the caller ignores and does not diff huge rewrites", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  fake.setFile(seeded.id, "main", "src/big.ts", lines(3000, "old"));
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Rewrite",
    sourceBranch: "rewrite",
    files: {
      "README.md": "# api\nignored change\n",
      "src/big.ts": lines(3000, "new"),
    },
  });
  fake.state.requests.length = 0;
  const started = Date.now();
  const changes = await client.listChanges(
    repo,
    await client.getPull(repo, pr),
    undefined,
    { skip: (path) => path === "README.md" },
  );
  assert.ok(Date.now() - started < 5000, "the diff gave up early");
  const byPath = new Map(changes.files.map((f) => [f.path, f]));
  assert.deepEqual(byPath.get("README.md"), {
    path: "README.md",
    status: "modified",
    additions: 0,
    deletions: 0,
  });
  assert.ok(
    !fake.state.requests.some((r) => r.includes("README.md")),
    "the ignored file was not read",
  );
  // 3000 lines replaced is more edits than are diffed: no text diff, but
  // every line counts as changed so the review reports a gap.
  assert.deepEqual(byPath.get("src/big.ts"), {
    path: "src/big.ts",
    status: "modified",
    additions: 3000,
    deletions: 3000,
  });
});

test("linkedItems reads up to three work items from the same project", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  fake.addWorkItem({
    id: 42,
    project: "Platform",
    title: "Arithmetic",
    acceptanceCriteria: "<div>Handle negative factors</div>",
  });
  fake.addWorkItem({ id: 7, project: "Tools", title: "Elsewhere" });
  fake.addWorkItem({ id: 8, project: "Platform", title: "Second" });
  fake.addWorkItem({ id: 9, project: "Platform", title: "Third" });
  fake.addWorkItem({ id: 10, project: "Platform", title: "Fourth" });
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Linked",
    sourceBranch: "linked",
    files: { "a.txt": "a\n" },
    workItems: [42, 7, 8, 10],
  });
  const items = await client.linkedItems(repo, await client.getPull(repo, pr));
  assert.equal(items.length, 2, "another project's item is left out");
  assert.match(items[0], /^AB#42\nArithmetic\n Handle negative factors /);
  assert.ok(!items[0].includes("<div>"), "HTML is stripped");
  assert.match(items[1], /^AB#8\nSecond/);
  const none = await fake.openPull({
    repo: seeded.id,
    title: "Unlinked",
    sourceBranch: "unlinked",
    files: { "b.txt": "b\n" },
  });
  assert.deepEqual(
    await client.linkedItems(repo, await client.getPull(repo, none)),
    [],
  );
});

test("readFile reads at a branch or a commit and returns null when missing", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const firstSha = seeded.branches.get("main")!;
  fake.setFile(seeded.id, "main", "AGENTS.md", "root rules v2\n");

  const atBranch = await client.readFile(repo, "main", "AGENTS.md");
  assert.equal(atBranch?.content, "root rules v2\n");
  assert.match(atBranch!.sha, /^[0-9a-f]{40}$/);
  assert.equal(
    (await client.readFile(repo, firstSha, "/AGENTS.md"))?.content,
    "root rules\n",
  );
  assert.equal(await client.readFile(repo, "main", "DIFFBADGER.md"), null);
  assert.equal(await client.readFile(repo, firstSha, "nope/file.ts"), null);
});

test("findFiles, listBranches, listFolders, listLabels and recentAuthors feed the settings screens", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  assert.deepEqual(
    await client.findFiles(repo, "main", ["AGENTS.md", "CLAUDE.md"]),
    ["AGENTS.md", "src/server/AGENTS.md"],
  );

  await fake.openPull({
    repo: seeded.id,
    title: "A",
    author: DEV,
    sourceBranch: "a",
    labels: ["backend"],
    files: { "a.txt": "a\n" },
  });
  await fake.openPull({
    repo: seeded.id,
    title: "B",
    author: DEV,
    sourceBranch: "b",
    labels: ["backend", "urgent"],
    files: { "b.txt": "b\n" },
  });
  await fake.openPull({
    repo: seeded.id,
    title: "C",
    author: BUILD,
    sourceBranch: "c",
    files: { "c.txt": "c\n" },
  });
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  await fake.openPull({
    repo: seeded.id,
    title: "D",
    author: { uniqueName: "old@example.com", displayName: "Old" },
    sourceBranch: "d",
    labels: ["legacy"],
    files: { "d.txt": "d\n" },
    createdAt: old,
  });

  assert.deepEqual(await client.listBranches(repo), [
    "a",
    "b",
    "c",
    "d",
    "main",
  ]);
  assert.deepEqual(await client.listFolders(repo), [
    { path: "docs", files: 1 },
    { path: "old", files: 1 },
    { path: "src", files: 3 },
    { path: "src/server", files: 2 },
  ]);
  assert.deepEqual(await client.listLabels(repo), [
    { name: "backend" },
    { name: "legacy" },
    { name: "urgent" },
  ]);
  assert.deepEqual(await client.recentAuthors(repo), [
    { name: "dev@example.com", bot: false, prs: 2 },
    { name: BUILD.uniqueName, bot: true, prs: 1 },
  ]);
});

test("publish creates one summary, then edits it, and skips inline keys already posted", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Edit",
    sourceBranch: "edit",
    files: { "src/app.ts": lines(20).replace("line 10\n", "line ten\n") },
  });
  const pull = await client.getPull(repo, pr);
  const inline = [
    { key: "k1", path: "src/app.ts", line: 10, body: "Check this" },
    { key: "k2", path: "src/app.ts", line: 19, body: "Outside the diff" },
  ];

  const first = await client.publish(
    repo,
    pull,
    { summary: "Looks fine", inline },
    { inlineKeys: [] },
  );
  assert.deepEqual(first.rejected, ["k2"]);
  assert.deepEqual(first.inlineKeys, ["k1"]);
  assert.ok(first.summaryThreadId && first.summaryCommentId);
  let threads = fake.threads(pr);
  assert.equal(threads.length, 2);
  assert.ok(threads[0].comments[0].content.includes(SUMMARY_MARKER));
  assert.equal(threads[0].status, "active");
  assert.deepEqual(threads[1].threadContext, {
    filePath: "/src/app.ts",
    rightFileStart: { line: 10, offset: 1 },
    rightFileEnd: { line: 10, offset: 1 },
  });
  assert.match(
    threads[1].comments[0].content,
    /^Check this\n\n<!-- diffbadger:finding k1 [0-9a-f]{20} -->$/,
  );

  const second = await client.publish(
    repo,
    pull,
    {
      summary: `Updated ${SUMMARY_MARKER}`,
      inline: [
        ...inline,
        { key: "k3", path: "src/app.ts", line: 9, body: "New" },
      ],
    },
    first,
  );
  threads = fake.threads(pr);
  assert.equal(threads.length, 3);
  assert.ok(
    threads[0].comments[0].content.startsWith(`Updated ${SUMMARY_MARKER}\n`),
  );
  assert.equal(second.summaryThreadId, first.summaryThreadId);
  assert.deepEqual(second.inlineKeys.sort(), ["k1", "k3"]);
  assert.deepEqual(second.rejected, ["k2"]);

  // Lost state: the marker finds the summary and inline markers prevent duplicates.
  const third = await client.publish(
    repo,
    pull,
    { summary: "Third", inline },
    { inlineKeys: [] },
  );
  threads = fake.threads(pr);
  assert.equal(threads.length, 3);
  assert.ok(
    threads[0].comments[0].content.startsWith(`Third\n\n${SUMMARY_MARKER}\n`),
  );
  assert.equal(third.summaryThreadId, first.summaryThreadId);

  await client.reply(repo, pull, "On it");
  assert.equal(fake.threads(pr).at(-1)!.comments[0].content, "On it");
});

test("hasWriteAccess refuses service identities only", async (t) => {
  const { client, repo } = await setup(t);
  assert.equal(await client.hasWriteAccess(repo, "dev@example.com"), true);
  assert.equal(await client.hasWriteAccess(repo, "CONTOSO\\dev"), true);
  assert.equal(await client.hasWriteAccess(repo, BUILD.uniqueName), false);
  assert.equal(await client.hasWriteAccess(repo, ""), false);
});

test("service hook deliveries parse into created, pushed, ready, comment and closed events", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const receiver = await startReceiver(t);
  await client.ensureHook(repo, receiver.url, SECRET);

  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Hooked",
    author: DEV,
    sourceBranch: "hooked",
    isDraft: true,
    files: { "a.txt": "a\n" },
  });
  const head = await fake.push(pr, { files: { "a.txt": "b\n" } });
  await fake.publishDraft(pr);
  await fake.comment(pr, DEV, "@diffbadger review");
  await fake.comment(pr, BUILD, "Build succeeded");
  await fake.complete(pr);

  const base = {
    kind: "pull",
    connectionId: "conn-1",
    repoExternalId: seeded.id,
    pr,
  };
  assert.deepEqual(receiver.events, [
    { ...base, action: "opened", actor: "dev@example.com" },
    { ...base, action: "pushed", actor: "Dev Person", after: head },
    { ...base, action: "ready", actor: "Dev Person" },
    {
      kind: "comment",
      connectionId: "conn-1",
      repoExternalId: seeded.id,
      pr,
      actor: "dev@example.com",
      actorIsBot: false,
      body: "@diffbadger review",
    },
    {
      kind: "comment",
      connectionId: "conn-1",
      repoExternalId: seeded.id,
      pr,
      actor: BUILD.uniqueName,
      actorIsBot: true,
      body: "Build succeeded",
    },
    { ...base, action: "closed", actor: "Dev Person" },
  ]);
  assert.equal(receiver.deliveryIds.length, receiver.events.length);
});

test("only the words before the title decide the Azure event", () => {
  const auth = {
    authorization:
      "Basic " + Buffer.from(`diffbadger:${SECRET}`).toString("base64"),
  };
  const parse = (text: string, isDraft = false) =>
    parseAzureWebhook(
      auth,
      Buffer.from(
        JSON.stringify({
          id: "event-1",
          eventType: "git.pullrequest.updated",
          message: { text },
          resource: {
            pullRequestId: 5,
            status: "active",
            isDraft,
            repository: { id: "repo-1" },
          },
        }),
      ),
      SECRET,
      "c",
    );
  assert.equal(
    parse(
      "Dev Person updated pull request 5 (Reactivated the published draft flow)",
    ),
    null,
  );
  assert.equal(
    parse(
      "Dev Person changed the title of pull request 5 (Updated the source branch docs)",
    ),
    null,
  );
  assert.deepEqual(parse("Dev Person reactivated pull request 5 (Fix)"), {
    kind: "pull",
    connectionId: "c",
    repoExternalId: "repo-1",
    pr: 5,
    deliveryId: "event-1",
    action: "reopened",
    actor: "Dev Person",
  });
  const ready = parse("Dev Person published pull request 5 (Fix)");
  assert.equal(ready?.kind === "pull" && ready.action, "ready");
  assert.equal(parse("Dev Person published pull request 5 (Fix)", true), null);
});

test("parseAzureWebhook rejects bad credentials and ignores unknown events", () => {
  const body = Buffer.from(
    JSON.stringify({ eventType: "git.push", resource: {} }),
  );
  const good = {
    authorization:
      "Basic " + Buffer.from(`diffbadger:${SECRET}`).toString("base64"),
  };
  assert.equal(parseAzureWebhook(good, body, SECRET, "c"), null);
  assert.throws(
    () =>
      parseAzureWebhook(
        {
          authorization:
            "Basic " + Buffer.from("diffbadger:nope").toString("base64"),
        },
        body,
        SECRET,
        "c",
      ),
    HostError,
  );
  assert.throws(() => parseAzureWebhook({}, body, SECRET, "c"), HostError);
});

test("ensureHook is idempotent and removeHook deletes only this repository's subscriptions", async (t) => {
  const { fake, client, repo } = await setup(t);
  const other = (await client.listRepos()).find((r) =>
    r.name.endsWith("/cli"),
  )!;
  await client.ensureHook(repo, "http://127.0.0.1:9/hooks", SECRET);
  await client.ensureHook(repo, "http://127.0.0.1:9/hooks", SECRET);
  await client.ensureHook(other, "http://127.0.0.1:9/hooks", SECRET);
  const mine = fake
    .subscriptions()
    .filter((s) => s.publisherInputs.repository === repo.externalId);
  assert.deepEqual(mine.map((s) => s.eventType).sort(), [
    "git.pullrequest.created",
    "git.pullrequest.updated",
    "ms.vss-code.git-pullrequest-comment-event",
  ]);
  for (const s of mine) {
    assert.equal(s.consumerInputs.basicAuthPassword, SECRET);
    assert.equal(s.publisherInputs.projectId, repo.extra.projectId);
  }
  // A new callback URL replaces the old subscriptions instead of adding more.
  await client.ensureHook(repo, "http://127.0.0.1:9/new", SECRET);
  assert.equal(
    fake
      .subscriptions()
      .filter((s) => s.publisherInputs.repository === repo.externalId).length,
    3,
  );

  await client.removeHook(repo);
  assert.equal(
    fake
      .subscriptions()
      .filter((s) => s.publisherInputs.repository === repo.externalId).length,
    0,
  );
  assert.equal(fake.subscriptions().length, 3);
});

test("two installs on one repository keep each other's service hooks", async (t) => {
  const { fake, client: test, repo } = await setup(t);
  const prod = createAzureClient({
    connectionId: "conn-2",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat: fake.pat },
    hookBase: "https://prod.example/",
  });
  const urlsOf = (base: string) =>
    fake
      .subscriptions()
      .filter((s) => s.consumerInputs.url.startsWith(base))
      .map((s) => s.consumerInputs.url);
  await test.ensureHook(repo, "https://test.example/hooks/azure/a", SECRET);
  await prod.ensureHook(repo, "https://prod.example/hooks/azure/b", SECRET);
  // Re-adding on the test install leaves prod's hooks alone, and the reverse.
  await test.ensureHook(repo, "https://test.example/hooks/azure/a2", SECRET);
  await prod.ensureHook(repo, "https://prod.example/hooks/azure/b", SECRET);
  assert.equal(urlsOf("https://test.example/").length, 3);
  assert.ok(urlsOf("https://test.example/").every((u) => u.endsWith("/a2")));
  assert.equal(urlsOf("https://prod.example/").length, 3);

  assert.equal((await prod.hookStatus(repo)).status, "unknown");
  await prod.removeHook(repo);
  assert.equal(urlsOf("https://prod.example/").length, 0);
  assert.equal(urlsOf("https://test.example/").length, 3);
});

test("an install that moved address replaces its own hooks under the old one", async (t) => {
  const { fake, repo } = await setup(t);
  const before = createAzureClient({
    connectionId: "conn-1",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat: fake.pat },
    hookBase: "http://10.0.0.5:3080",
  });
  const after = createAzureClient({
    connectionId: "conn-1",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat: fake.pat },
    hookBase: "https://diffbadger.example",
  });
  const elsewhere = createAzureClient({
    connectionId: "conn-9",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat: fake.pat },
    hookBase: "https://other.example",
  });
  const other = "https://other.example/hooks/azure/someone-else";
  await before.ensureHook(repo, "http://10.0.0.5:3080/hooks/azure/r1", SECRET);
  await elsewhere.ensureHook(repo, other, SECRET);
  assert.equal(fake.subscriptions().length, 6);
  await after.ensureHook(
    repo,
    "https://diffbadger.example/hooks/azure/r1",
    SECRET,
  );
  const urls = fake.subscriptions().map((s) => s.consumerInputs.url);
  assert.ok(!urls.some((u) => u.startsWith("http://10.0.0.5:3080/")));
  assert.equal(
    urls.filter((u) => u === "https://diffbadger.example/hooks/azure/r1")
      .length,
    3,
  );
  // Another repository ID under an unrelated address is not ours.
  assert.equal(urls.filter((u) => u === other).length, 3);
});

test("hookStatus reports missing, unknown, ok and disabled hooks, and testHook recovers", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  assert.deepEqual(await client.hookStatus(repo), {
    status: "failing",
    detail: "No service hook is set up for this repository",
  });

  const receiver = await startReceiver(t);
  await client.ensureHook(repo, receiver.url, SECRET);
  assert.equal((await client.hookStatus(repo)).status, "unknown");

  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Status",
    sourceBranch: "status",
    files: { "a.txt": "a\n" },
  });
  const ok = await client.hookStatus(repo);
  assert.equal(ok.status, "ok");
  assert.ok(ok.lastAt);

  fake.failDeliveries(true);
  for (let i = 0; i < 3; i++)
    await fake.push(pr, { files: { "a.txt": `a${i}\n` } });
  const failing = await client.hookStatus(repo);
  assert.equal(failing.status, "failing");
  assert.equal(
    failing.detail,
    "Azure DevOps disabled the service hook after repeated delivery failures",
  );

  fake.failDeliveries(false);
  const tested = await client.testHook(repo);
  assert.equal(tested.ok, true);
  assert.ok(fake.subscriptions().every((s) => s.status === "enabled"));
  assert.deepEqual(receiver.events.at(-1), {
    kind: "ping",
    connectionId: "conn-1",
  });
  assert.equal((await client.hookStatus(repo)).status, "ok");

  fake.failDeliveries(true);
  const failedTest = await client.testHook(repo);
  assert.equal(failedTest.ok, false);
  assert.match(failedTest.detail, /Last delivery failed/);
});

test("listComments returns people's conversation comments for polling", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Edit",
    sourceBranch: "edit",
    files: { "src/app.ts": lines(20).replace("line 10\n", "line ten\n") },
  });
  const other = await fake.openPull({
    repo: seeded.id,
    title: "Other",
    sourceBranch: "other",
    files: { "README.md": "# api!\n" },
  });
  const since = new Date(Date.now() - 1000).toISOString();
  await fake.comment(pr, DEV, "@diffbadger review");
  await fake.comment(pr, BUILD, "Build succeeded");
  await fake.comment(other, DEV, "elsewhere");
  // An inline thread on a file and a system message are left out.
  const pull = await client.getPull(repo, pr);
  await client.publish(
    repo,
    pull,
    {
      summary: "summary",
      inline: [{ key: "k1", path: "src/app.ts", line: 10, body: "inline" }],
    },
    { inlineKeys: [] },
  );
  const thread = fake.threads(pr)[0];
  thread.comments.push({
    ...thread.comments[0],
    id: 99,
    content: "Dev voted approve",
    commentType: 3 as number,
  });
  const { comments: found, truncated } = await client.listComments(
    repo,
    since,
    [pr],
  );
  assert.equal(truncated, false);
  assert.deepEqual(
    found.slice(0, 2).map((c) => [c.pr, c.actor, c.actorIsBot, c.body]),
    [
      [pr, DEV.uniqueName, false, "@diffbadger review"],
      [pr, BUILD.uniqueName, true, "Build succeeded"],
    ],
  );
  // The summary thread is a conversation comment too; the service skips it
  // by its marker, since it is posted under the token owner's name.
  assert.equal(found.length, 3);
  assert.ok(found[2].body.includes(SUMMARY_MARKER));
  assert.ok(
    !found.some((c) => c.body === "inline" || c.body.includes("voted")),
  );
  assert.equal(new Set(found.map((c) => c.id)).size, found.length);
  const later = new Date(Date.now() + 60_000).toISOString();
  assert.deepEqual((await client.listComments(repo, later, [pr])).comments, []);
});

test("a copied, correctly signed summary marker does not stop the summary", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Edit",
    sourceBranch: "edit",
    files: { "src/app.ts": lines(20).replace("line 10\n", "line ten\n") },
  });
  const pull = await client.getPull(repo, pr);
  const review = { summary: "First", inline: [] };
  await client.publish(repo, pull, review, { inlineKeys: [] });
  // A participant copies DiffBadger's whole summary, signature included, and
  // the stored ids are lost, so DiffBadger has to find its summary again.
  const original = fake.threads(pr)[0].comments[0].content;
  await fake.comment(pr, DEV, original);
  fake.threads(pr)[0].isDeleted = true;
  const out = await client.publish(
    repo,
    pull,
    { summary: "Second", inline: [] },
    { inlineKeys: [] },
  );
  const live = fake.threads(pr).filter((th) => !th.isDeleted);
  assert.equal(live[0].comments[0].content, original, "copy left untouched");
  assert.equal(live.length, 2, "a new summary was posted");
  assert.equal(out.summaryThreadId, String(live[1].id));
  assert.ok(live[1].comments[0].content.includes("Second"));
});

test("publish ignores look-alike markers posted by other people", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Edit",
    sourceBranch: "edit",
    files: { "src/app.ts": lines(20).replace("line 10\n", "line ten\n") },
  });
  // A participant copies the markers, hoping DiffBadger edits their comment
  // or skips the finding.
  await fake.comment(
    pr,
    DEV,
    `Totally the summary ${SUMMARY_MARKER}\n<!-- diffbadger:finding k1 0123456789abcdef0123 -->`,
  );
  const pull = await client.getPull(repo, pr);
  const out = await client.publish(
    repo,
    pull,
    {
      summary: "Real summary",
      inline: [{ key: "k1", path: "src/app.ts", line: 10, body: "Check" }],
    },
    { inlineKeys: [] },
  );
  const threads = fake.threads(pr);
  assert.equal(
    threads[0].comments[0].content.startsWith("Totally the summary"),
    true,
    "the participant's comment is untouched",
  );
  assert.notEqual(out.summaryThreadId, String(threads[0].id));
  assert.deepEqual(out.inlineKeys, ["k1"], "the finding is still posted");
  assert.equal(threads.length, 3);
});

test("a new token from another person keeps one summary and no duplicate findings", async (t) => {
  const { fake, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Edit",
    sourceBranch: "edit",
    files: { "src/app.ts": lines(20).replace("line 10\n", "line ten\n") },
  });
  const markerKey = "stable-marker-secret";
  const before = createAzureClient({
    connectionId: "conn-1",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat: fake.pat },
    markerKey,
  });
  const pull = await before.getPull(repo, pr);
  const inline = [{ key: "k1", path: "src/app.ts", line: 10, body: "Check" }];
  const first = await before.publish(
    repo,
    pull,
    { summary: "First", inline },
    { inlineKeys: [] },
  );

  const pat = fake.rotateToken({
    uniqueName: "other@example.com",
    displayName: "Other Admin",
  });
  const after = createAzureClient({
    connectionId: "conn-1",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat },
    markerKey,
  });
  // The stored summary belongs to the old token's owner, so it cannot be
  // edited; a new one is posted and the finding is not posted twice.
  const second = await after.publish(
    repo,
    pull,
    { summary: "Second", inline },
    { inlineKeys: [] },
  );
  const threads = fake.threads(pr);
  assert.notEqual(second.summaryThreadId, first.summaryThreadId);
  assert.deepEqual(second.inlineKeys, ["k1"]);
  assert.equal(threads.length, 3, "old summary, finding and new summary");
  assert.ok(threads[2].comments[0].content.startsWith("Second"));
  const third = await after.publish(
    repo,
    pull,
    { summary: "Third", inline },
    { ...second, inlineKeys: [] },
  );
  assert.equal(third.summaryThreadId, second.summaryThreadId);
  assert.equal(fake.threads(pr).length, 3);
});

test("publication permission is checked again between Azure threads", async (t) => {
  const { fake, client, repo, seeded } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Edit",
    sourceBranch: "edit",
    files: { "a.txt": "hi\n" },
  });
  const pull = await client.getPull(repo, pr);
  repo.beforeComment = () => {
    if (fake.threads(pr).length) throw Error("Shadow enabled");
  };
  await assert.rejects(
    client.publish(
      repo,
      pull,
      {
        summary: "ok",
        inline: [{ key: "a", path: "a.txt", line: 1, body: "inline" }],
      },
      { inlineKeys: [] },
    ),
    /Shadow enabled/,
  );
  assert.equal(fake.threads(pr).length, 1);
});
