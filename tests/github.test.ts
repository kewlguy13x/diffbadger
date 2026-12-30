import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import {
  convertManifest,
  createGitHubClient,
  githubManifest,
  installUrl,
  manifestFormUrl,
  parseGitHubWebhook,
} from "../src/server/hosts/github.ts";
import { HostError } from "../src/server/hosts/shared.ts";
import {
  SUMMARY_MARKER,
  type HostEvent,
  type RepoRef,
} from "../src/server/hosts/types.ts";
import { startFakeGitHub, type FakeGitHub } from "./fakes/github.ts";

const FIVE_LINES = "one\ntwo\nthree\nfour\nfive\n";

// A webhook receiver that records every delivery and answers with a settable status.
async function startReceiver(t: TestContext) {
  const deliveries: { headers: IncomingHttpHeaders; body: Buffer }[] = [];
  let status = 200;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    deliveries.push({ headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/github`,
    deliveries,
    setStatus(code: number) {
      status = code;
    },
  };
}

async function setup(
  t: TestContext,
  files: Record<string, string> = { "a.txt": FIVE_LINES },
) {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());
  const receiver = await startReceiver(t);
  const created = fake.createApp({
    name: "DiffBadger Test",
    hookUrl: receiver.url,
  });
  const repo = fake.createRepo({
    owner: "acme",
    name: "widgets",
    files,
    labels: [
      { name: "bug", color: "d73a4a", description: "Something is broken" },
      { name: "review" },
    ],
  });
  fake.installApp(created.app);
  const client = createGitHubClient({
    connectionId: "conn-1",
    appId: created.appId,
    slug: created.slug,
    privateKey: created.privateKey,
    apiUrl: fake.apiUrl,
  });
  const ref = (await client.listRepos()).find(
    (r) => r.name === "acme/widgets",
  ) as RepoRef;
  return { fake, receiver, created, repo, client, ref };
}

function requestsTo(fake: FakeGitHub, fragment: string) {
  return fake.state.requests.filter((r) => r.path.includes(fragment));
}

test("manifest flow creates the App and installs it through redirects", async (t) => {
  const fake = await startFakeGitHub({ appOwner: "acme" });
  t.after(() => fake.close());
  fake.createRepo({
    owner: "acme",
    name: "widgets",
    files: { "README.md": "hi\n" },
  });

  const publicUrl = "https://diffbadger.example.test";
  assert.equal(
    githubManifest(publicUrl, "DiffBadger Test").hook_attributes?.url,
    `${publicUrl}/hooks/github`,
  );
  const hookUrl = `${publicUrl}/hooks/github/conn-1`;
  const manifest = githubManifest(publicUrl, "DiffBadger Test", { hookUrl });
  assert.equal(manifest.hook_attributes?.url, hookUrl);
  assert.equal(
    manifest.redirect_url,
    `${publicUrl}/api/github/manifest/callback`,
  );
  assert.equal(manifest.setup_url, `${publicUrl}/api/github/installed`);
  assert.deepEqual(manifest.default_events, [
    "pull_request",
    "issue_comment",
    "pull_request_review_comment",
  ]);
  assert.equal(manifest.default_permissions.pull_requests, "write");

  const formUrl = manifestFormUrl(fake.webUrl, "state-123");
  assert.equal(formUrl, `${fake.webUrl}/settings/apps/new?state=state-123`);
  assert.equal(
    manifestFormUrl(fake.webUrl, "state-123", "my-org"),
    `${fake.webUrl}/organizations/my-org/settings/apps/new?state=state-123`,
  );
  const posted = await fetch(formUrl, {
    method: "POST",
    body: new URLSearchParams({ manifest: JSON.stringify(manifest) }),
    redirect: "manual",
  });
  assert.equal(posted.status, 302);
  const callback = new URL(posted.headers.get("location") as string);
  assert.equal(`${callback.origin}${callback.pathname}`, manifest.redirect_url);
  assert.equal(callback.searchParams.get("state"), "state-123");
  const code = callback.searchParams.get("code") as string;
  assert.ok(code);

  const app = await convertManifest(code, fake.apiUrl);
  assert.equal(app.slug, "diffbadger-test");
  assert.match(app.appId, /^\d+$/);
  assert.match(app.privateKey, /BEGIN RSA PRIVATE KEY/);
  assert.ok(app.webhookSecret.length > 10);
  assert.ok(app.clientId);
  assert.equal(app.htmlUrl, `${fake.webUrl}/apps/diffbadger-test`);
  assert.equal(app.owner, "acme");
  await assert.rejects(
    convertManifest(code, fake.apiUrl),
    (e: unknown) => e instanceof HostError && e.status === 404,
  );

  const installPage = installUrl(fake.webUrl, app.slug);
  assert.equal(
    installPage,
    `${fake.webUrl}/apps/diffbadger-test/installations/new`,
  );
  const installed = await fetch(installPage, { redirect: "manual" });
  assert.equal(installed.status, 302);
  const setup = new URL(installed.headers.get("location") as string);
  assert.equal(`${setup.origin}${setup.pathname}`, manifest.setup_url);
  assert.equal(setup.searchParams.get("setup_action"), "install");
  const installationId = setup.searchParams.get("installation_id");
  assert.ok(installationId);

  const client = createGitHubClient({
    connectionId: "c",
    ...app,
    apiUrl: fake.apiUrl,
  });
  const repos = await client.listRepos();
  assert.deepEqual(
    repos.map((r) => [r.name, r.extra.installationId]),
    [["acme/widgets", installationId]],
  );
});

test("authenticates with an App JWT and caches installation tokens", async (t) => {
  const { fake, created, client, ref } = await setup(t);
  assert.equal(fake.state.tokensIssued, 1);
  await client.listLabels(ref);
  await client.listBranches(ref);
  assert.equal(
    fake.state.tokensIssued,
    1,
    "the token is reused while it is fresh",
  );

  // A revoked token is replaced once and the call still succeeds.
  fake.revokeTokens();
  await client.listBranches(ref);
  assert.equal(fake.state.tokensIssued, 2);

  // Tokens inside the five minute margin are refreshed before use.
  fake.setTokenTtl(4 * 60_000);
  fake.revokeTokens();
  await client.listBranches(ref);
  await client.listBranches(ref);
  assert.equal(fake.state.tokensIssued, 4);

  const bogus = await fetch(`${fake.apiUrl}/installation/repositories`, {
    headers: { authorization: "Bearer ghs_not_a_token" },
  });
  assert.equal(bogus.status, 401);

  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const impostor = createGitHubClient({
    connectionId: "conn-1",
    appId: created.appId,
    slug: created.slug,
    privateKey,
    apiUrl: fake.apiUrl,
  });
  await assert.rejects(impostor.listRepos(), (e: unknown) => {
    assert.ok(e instanceof HostError);
    assert.equal(e.status, 401);
    assert.match(e.message, /access was lost/);
    assert.doesNotMatch(e.message, /ghs_|BEGIN/);
    return true;
  });
});

test("lists repositories across installations and pages, and follows a rename", async (t) => {
  const { fake, created, client, repo, ref } = await setup(t);
  fake.createRepo({ owner: "acme", name: "gears" });
  fake.createRepo({ owner: "globex", name: "rockets", defaultBranch: "trunk" });
  fake.installApp(created.app);
  fake.setMaxPerPage(1);

  const repos = await client.listRepos();
  assert.deepEqual(
    repos.map((r) => [r.name, r.defaultBranch]),
    [
      ["acme/gears", "main"],
      ["acme/widgets", "main"],
      ["globex/rockets", "trunk"],
    ],
  );
  assert.notEqual(repos[0].extra.installationId, repos[2].extra.installationId);
  assert.equal(ref.externalId, String(repo.id));
  assert.deepEqual(ref.extra, {
    installationId: ref.extra.installationId,
    owner: "acme",
    repo: "widgets",
  });

  fake.renameRepo(repo, "sprockets");
  // A stale reference still works through GitHub's redirect.
  assert.deepEqual(await client.listBranches(ref), ["main"]);
});

test("maps pull requests", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const draft = await fake.openPull({
    repo,
    title: "Bump deps",
    body: "Automated",
    author: "renovate[bot]",
    authorType: "Bot",
    head: "renovate/deps",
    draft: true,
    labels: ["review"],
    files: { "a.txt": FIVE_LINES + "six\n" },
  });
  const closed = await fake.openPull({
    repo,
    title: "Old",
    author: "bob",
    head: "old",
    files: { "b.txt": "b\n" },
  });
  await fake.closePull(closed);

  const open = await client.listOpenPulls(ref);
  assert.deepEqual(
    open.map((p) => p.number),
    [draft.number],
  );
  const pull = await client.getPull(ref, draft.number);
  assert.deepEqual(pull, {
    number: draft.number,
    title: "Bump deps",
    body: "Automated",
    author: "renovate[bot]",
    authorIsBot: true,
    draft: true,
    state: "open",
    labels: ["review"],
    targetBranch: "main",
    sourceBranch: "renovate/deps",
    headSha: draft.headSha,
    baseSha: draft.baseSha,
    url: `${fake.webUrl}/acme/widgets/pull/${draft.number}`,
  });
  assert.equal((await client.getPull(ref, closed.number)).state, "closed");
  await assert.rejects(
    client.getPull(ref, 999),
    (e: unknown) => e instanceof HostError && e.status === 404,
  );
});

test("GitHub label approval requires complete history and the latest matching event", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const pr = await fake.openPull({
    repo,
    title: "Change",
    author: "dev",
    head: "branch",
  });
  const actor = () => client.labelActor!(ref, pr.number, "review");
  assert.equal(await actor(), undefined);
  await fake.addLabel(pr, "Review", "alice");
  await fake.addLabel(pr, "bug", "bob");
  assert.equal(await actor(), "alice");
  await fake.removeLabel(pr, "Review");
  assert.equal(await actor(), undefined);
  await fake.addLabel(pr, "Review", "carol");
  fake.setMaxPerPage(1);
  assert.equal(await actor(), "carol");
  for (let i = 0; i < 100; i++)
    pr.labelEvents.push({ event: "labeled", name: "other", actor: "dev" });
  await assert.rejects(actor, /too many events to verify label approval/);
});

test("lists the full diff across pages with renames, removals and binaries", async (t) => {
  const { fake, client, ref, repo } = await setup(t, {
    "a.txt": FIVE_LINES,
    "old.txt": "gone\n",
    "keep.txt": "same content\n",
  });
  const pr = await fake.openPull({
    repo,
    title: "Mixed",
    author: "alice",
    head: "mixed",
    files: {
      "a.txt": FIVE_LINES.replace("three", "THREE"),
      "old.txt": null,
      "new.txt": "new\n",
      "img.png": "\0PNG",
    },
    renames: { "keep.txt": "moved/keep.txt" },
  });
  const pull = await client.getPull(ref, pr.number);
  fake.setMaxPerPage(2);

  const changes = await client.listChanges(ref, pull);
  assert.equal(changes.incremental, false);
  assert.equal(changes.forcePushed, false);
  assert.equal(requestsTo(fake, `/pulls/${pr.number}/files`).length, 3);
  const byPath = new Map(changes.files.map((f) => [f.path, f]));
  assert.deepEqual([...byPath.keys()].sort(), [
    "a.txt",
    "img.png",
    "moved/keep.txt",
    "new.txt",
    "old.txt",
  ]);

  const modified = byPath.get("a.txt");
  assert.equal(modified?.status, "modified");
  assert.equal(modified?.additions, 1);
  assert.equal(modified?.deletions, 1);
  assert.match(
    modified?.patch ?? "",
    /^@@ -1,5 \+1,5 @@\n one\n two\n-three\n\+THREE/,
  );
  assert.equal(byPath.get("new.txt")?.status, "added");
  assert.match(byPath.get("new.txt")?.patch ?? "", /^@@ -0,0 \+1,1 @@\n\+new/);
  assert.equal(byPath.get("old.txt")?.status, "removed");
  assert.equal(byPath.get("old.txt")?.binary, undefined);
  assert.deepEqual(byPath.get("img.png"), {
    path: "img.png",
    status: "added",
    additions: 0,
    deletions: 0,
    binary: true,
  });
  const renamed = byPath.get("moved/keep.txt");
  assert.equal(renamed?.status, "renamed");
  assert.equal(renamed?.previousPath, "keep.txt");
});

test("lists incremental changes, and the full diff after a force push", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const pr = await fake.openPull({
    repo,
    title: "Work",
    author: "alice",
    head: "work",
    files: { "b.txt": "b1\n" },
  });
  const first = pr.headSha;
  await fake.push(pr, { files: { "c.txt": "c1\n" } });
  let pull = await client.getPull(ref, pr.number);

  const incremental = await client.listChanges(ref, pull, first);
  assert.equal(incremental.incremental, true);
  assert.equal(incremental.forcePushed, false);
  assert.deepEqual(
    incremental.files.map((f) => f.path),
    ["c.txt"],
  );

  const identical = await client.listChanges(ref, pull, pull.headSha);
  assert.deepEqual(identical, {
    files: [],
    incremental: true,
    forcePushed: false,
  });

  const beforeForce = pull.headSha;
  await fake.push(pr, { files: { "d.txt": "d1\n" }, force: true });
  pull = await client.getPull(ref, pr.number);
  const forced = await client.listChanges(ref, pull, beforeForce);
  assert.equal(forced.incremental, false);
  assert.equal(forced.forcePushed, true);
  assert.deepEqual(forced.files.map((f) => f.path).sort(), [
    "b.txt",
    "c.txt",
    "d.txt",
  ]);

  const unknown = await client.listChanges(ref, pull, "0".repeat(40));
  assert.equal(unknown.forcePushed, true);
  assert.equal(unknown.incremental, false);
});

test("updated branches keep only the pull request's own files in incremental changes", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const pr = await fake.openPull({
    repo,
    title: "Work",
    author: "alice",
    head: "work",
    files: { "b.txt": "b1\n" },
  });
  const first = pr.headSha;
  fake.setFile(repo, "main", "main-only.txt", "from main\n");
  await fake.updateBranch(pr);
  await fake.push(pr, { files: { "c.txt": "c1\n" } });
  const pull = await client.getPull(ref, pr.number);

  const changes = await client.listChanges(ref, pull, first);
  assert.equal(changes.incremental, true);
  assert.equal(changes.forcePushed, false);
  assert.deepEqual(
    changes.files.map((f) => f.path),
    ["c.txt"],
  );
  // Without a merge commit the compare result is used as it is.
  const after = pull.headSha;
  await fake.push(pr, { files: { "d.txt": "d1\n" } });
  const plain = await client.listChanges(
    ref,
    await client.getPull(ref, pr.number),
    after,
  );
  assert.deepEqual(
    plain.files.map((f) => f.path),
    ["d.txt"],
  );
});

test("a file both the target branch and the pull request changed keeps only the pull request's lines", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const pr = await fake.openPull({
    repo,
    title: "Work",
    author: "alice",
    head: "work",
    files: { "b.txt": "b1\n" },
  });
  const first = pr.headSha;
  fake.setFile(repo, "main", "b.txt", "b1\nfrom main\n");
  await fake.updateBranch(pr);
  await fake.push(pr, { files: { "b.txt": "b1\nfrom main\npr2\n" } });
  const pull = await client.getPull(ref, pr.number);

  const changes = await client.listChanges(ref, pull, first);
  assert.equal(changes.incremental, true);
  const shared = changes.files.find((f) => f.path === "b.txt");
  assert.ok(shared?.patch?.includes("+pr2"));
  assert.ok(!shared?.patch?.includes("+from main"));
});

test("says when GitHub cut the file list or the tree short", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const files: Record<string, string> = {};
  for (let i = 0; i < 3001; i++) files[`f/${i}.txt`] = `${i}\n`;
  const pr = await fake.openPull({
    repo,
    title: "Huge",
    author: "alice",
    head: "huge",
    files,
  });
  const pull = await client.getPull(ref, pr.number);
  const changes = await client.listChanges(ref, pull);
  assert.equal(changes.files.length, 3000);
  assert.equal(changes.truncated, true);

  const small = await fake.openPull({
    repo,
    title: "Small",
    author: "alice",
    head: "small",
    files: { "s.txt": "s\n" },
  });
  const whole = await client.listChanges(
    ref,
    await client.getPull(ref, small.number),
  );
  assert.equal("truncated" in whole, false);

  assert.equal((await client.listFiles(ref, "main")).truncated, undefined);
  fake.truncateTrees(true);
  assert.equal((await client.listFiles(ref, "main")).truncated, true);
});

test("rate limits become retryable 429 errors", async (t) => {
  const { fake, client, ref } = await setup(t);
  const fails = async (
    status: number,
    reply: { headers?: Record<string, string>; message?: string },
  ) => {
    fake.failNext("/branches", status, 1, reply);
    try {
      await client.listBranches(ref);
    } catch (e) {
      assert.ok(e instanceof HostError);
      return { status: e.status, message: e.message };
    }
    throw Error("expected a failure");
  };
  assert.deepEqual(
    await fails(403, { headers: { "x-ratelimit-remaining": "0" } }),
    { status: 429, message: "GitHub rate limit reached; try again later" },
  );
  const secondary = {
    status: 429,
    message: "GitHub secondary rate limit reached; try again later",
  };
  assert.deepEqual(
    await fails(403, { headers: { "retry-after": "60" } }),
    secondary,
  );
  assert.deepEqual(
    await fails(403, {
      message: "You have exceeded a secondary rate limit. Please wait.",
    }),
    secondary,
  );
  assert.equal((await fails(429, {})).status, 429);
  const denied = await fails(403, {});
  assert.equal(denied.status, 403);
  assert.match(denied.message, /a permission is missing/);
});

test("linked issues come from #references, skipping pull requests and unknown numbers", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  fake.addIssue(repo, {
    number: 42,
    title: "Guard the API",
    body: "Require authenticated users",
  });
  fake.addIssue(repo, { number: 43, title: "No body" });
  const other = await fake.openPull({
    repo,
    title: "Other",
    author: "bob",
    head: "other",
    files: { "o.txt": "o\n" },
  });
  const pr = await fake.openPull({
    repo,
    title: "Fixes #42",
    body: "See #999 and (#43). Not a reference: a#44",
    author: "alice",
    head: "linked",
    files: { "l.txt": "l\n" },
  });
  const items = (number: number) =>
    client.getPull(ref, number).then((pull) => client.linkedItems(ref, pull));
  assert.deepEqual(await items(pr.number), [
    "#42 Guard the API\nRequire authenticated users",
    "#43 No body\n",
  ]);
  const mentions = await fake.openPull({
    repo,
    title: `Follows #${other.number}`,
    author: "alice",
    head: "mentions",
    files: { "m.txt": "m\n" },
  });
  assert.deepEqual(
    await items(mentions.number),
    [],
    "pull requests are left out",
  );
});

test("reads files and finds context files by base name", async (t) => {
  const { fake, client, ref, repo } = await setup(t, {
    "AGENTS.md": "root rules\n",
    "CLAUDE.md": "claude\n",
    "src/AGENTS.md": "src rules\n",
    "src/lib/AGENTS.md": "lib rules\n",
    "docs/agents.md": "lowercase is a different name\n",
    "src/index.ts": "export {};\n",
  });
  const file = await client.readFile(ref, "main", "src/AGENTS.md");
  assert.equal(file?.content, "src rules\n");
  assert.match(file?.sha ?? "", /^[0-9a-f]{40}$/);
  assert.equal(file?.updatedAt, undefined);
  assert.equal(requestsTo(fake, "/commits?").length, 0, "no history lookup");
  const dated = await client.readFile(ref, "main", "src/AGENTS.md", {
    withUpdatedAt: true,
  });
  assert.ok(dated?.updatedAt && !Number.isNaN(Date.parse(dated.updatedAt)));
  assert.equal(await client.readFile(ref, "main", "MISSING.md"), null);
  assert.equal(
    await client.readFile(ref, "main", "src"),
    null,
    "a folder is not a file",
  );

  const sha = fake.setFile(repo, "main", "DIFFBADGER.md", "Be strict.\n");
  assert.equal(
    (await client.readFile(ref, sha, "DIFFBADGER.md"))?.content,
    "Be strict.\n",
  );

  assert.deepEqual(await client.findFiles(ref, "main", ["AGENTS.md"]), [
    "AGENTS.md",
    "src/AGENTS.md",
    "src/lib/AGENTS.md",
  ]);
  assert.deepEqual(
    await client.findFiles(ref, "main", ["AGENTS.md", "CLAUDE.md"]),
    ["AGENTS.md", "CLAUDE.md", "src/AGENTS.md", "src/lib/AGENTS.md"],
  );
});

test("suggests branches, labels, recent authors and folders", async (t) => {
  const { fake, client, ref, repo } = await setup(t, {
    "README.md": "x\n",
    "docs/guide.md": "x\n",
    "src/a.ts": "x\n",
    "src/lib/b.ts": "x\n",
    "src/lib/deep/c.ts": "x\n",
  });
  fake.createBranch(repo, "develop");
  await fake.openPull({
    repo,
    title: "1",
    author: "alice",
    head: "f1",
    files: { "1.txt": "1\n" },
  });
  await fake.openPull({
    repo,
    title: "2",
    author: "alice",
    head: "f2",
    files: { "2.txt": "2\n" },
  });
  await fake.openPull({
    repo,
    title: "3",
    author: "renovate[bot]",
    authorType: "Bot",
    head: "f3",
    files: { "3.txt": "3\n" },
  });
  const old = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
  await fake.openPull({
    repo,
    title: "4",
    author: "carol",
    head: "f4",
    files: { "4.txt": "4\n" },
    createdAt: old,
  });

  assert.deepEqual(await client.listBranches(ref), [
    "develop",
    "f1",
    "f2",
    "f3",
    "f4",
    "main",
  ]);
  assert.deepEqual(await client.listLabels(ref), [
    { name: "bug", color: "#d73a4a", description: "Something is broken" },
    { name: "review", color: "#ededed" },
  ]);
  assert.deepEqual(await client.recentAuthors(ref), [
    { name: "alice", bot: false, prs: 2 },
    { name: "renovate[bot]", bot: true, prs: 1 },
  ]);
  assert.deepEqual(await client.listFolders(ref), [
    { path: "docs", files: 1 },
    { path: "src", files: 3 },
    { path: "src/lib", files: 2 },
  ]);
});

test("publish edits one summary comment and posts each inline comment once", async (t) => {
  const { fake, client, ref, repo, created } = await setup(t);
  const pr = await fake.openPull({
    repo,
    title: "Change",
    author: "alice",
    head: "change",
    files: { "a.txt": FIVE_LINES.replace("three", "THREE") },
  });
  // A person quoting the marker must not be mistaken for the bot's summary.
  await fake.comment(pr, "alice", `Quoting ${SUMMARY_MARKER}`);
  const pull = await client.getPull(ref, pr.number);
  const bot = `${created.slug}[bot]`;
  const botComments = () => fake.commentsOn(pr).filter((c) => c.author === bot);

  const first = await client.publish(
    ref,
    pull,
    {
      summary: "First pass",
      inline: [
        { key: "k1", path: "a.txt", line: 3, body: "Shouting" },
        { key: "k2", path: "a.txt", line: 50, body: "Outside the diff" },
      ],
    },
    { inlineKeys: [] },
  );
  assert.deepEqual(first.inlineKeys, ["k1"]);
  assert.deepEqual(first.rejected, ["k2"]);
  assert.ok(first.summaryCommentId);
  assert.equal(botComments().length, 1);
  assert.equal(botComments()[0].body, `First pass\n\n${SUMMARY_MARKER}`);
  const [inline] = fake.reviewCommentsOn(pr);
  assert.equal(inline.body, "Shouting\n\n<!-- diffbadger:finding k1 -->");
  assert.equal(inline.commitId, pull.headSha);
  assert.equal(inline.side, "RIGHT");

  const second = await client.publish(
    ref,
    pull,
    {
      summary: `Second pass ${SUMMARY_MARKER}`,
      inline: [
        { key: "k1", path: "a.txt", line: 3, body: "Shouting" },
        { key: "k3", path: "a.txt", line: 4, body: "Context line" },
      ],
    },
    first,
  );
  assert.equal(second.summaryCommentId, first.summaryCommentId);
  assert.deepEqual(second.inlineKeys.sort(), ["k1", "k3"]);
  assert.deepEqual(second.rejected, []);
  assert.equal(botComments().length, 1);
  assert.equal(botComments()[0].body, `Second pass ${SUMMARY_MARKER}`);
  assert.equal(fake.reviewCommentsOn(pr).length, 2);

  // With the stored state lost, the summary and inline keys are found on the pull request.
  const third = await client.publish(
    ref,
    pull,
    {
      summary: "Third pass",
      inline: [
        { key: "k1", path: "a.txt", line: 3, body: "Shouting" },
        { key: "k3", path: "a.txt", line: 4, body: "Context line" },
      ],
    },
    { inlineKeys: [] },
  );
  assert.equal(third.summaryCommentId, first.summaryCommentId);
  assert.deepEqual(third.inlineKeys.sort(), ["k1", "k3"]);
  assert.equal(botComments().length, 1);
  assert.equal(fake.reviewCommentsOn(pr).length, 2);

  await client.reply(ref, pull, "On it.");
  assert.equal(botComments().length, 2);
  assert.equal(botComments()[1].body, "On it.");
});

test("checks write access through collaborator permissions", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  fake.setPermission(repo, "writer", "write");
  fake.setPermission(repo, "maintainer", "maintain");
  fake.setPermission(repo, "triager", "triage");
  fake.setPermission(repo, "reader", "read");
  assert.equal(
    await client.hasWriteAccess(ref, "acme"),
    true,
    "the owner is an admin",
  );
  assert.equal(await client.hasWriteAccess(ref, "writer"), true);
  assert.equal(await client.hasWriteAccess(ref, "maintainer"), true);
  assert.equal(await client.hasWriteAccess(ref, "triager"), false);
  assert.equal(await client.hasWriteAccess(ref, "reader"), false);
  assert.equal(await client.hasWriteAccess(ref, "stranger"), false);
});

test("parses signed webhooks for every mapped event", async (t) => {
  const { fake, client, ref, repo, receiver, created } = await setup(t);
  const parse = (d: { headers: IncomingHttpHeaders; body: Buffer }) =>
    parseGitHubWebhook(d.headers, d.body, created.webhookSecret, "conn-1");

  await fake.ping();
  const pr = await fake.openPull({
    repo,
    title: "T",
    author: "alice",
    head: "t",
    files: { "x.txt": "x\n" },
  });
  const after = await fake.push(pr, { files: { "y.txt": "y\n" } });
  await fake.setDraft(pr);
  await fake.markReady(pr);
  await fake.addLabel(pr, "review");
  await fake.removeLabel(pr, "review");
  await fake.editPull(pr, { title: "T2" });
  await fake.closePull(pr);
  await fake.reopenPull(pr);
  await fake.comment(pr, "alice", "@diffbadger review");
  await client.reply(ref, await client.getPull(ref, pr.number), "Queued.");
  await fake.settle();

  const events = receiver.deliveries.map((d) => {
    const event = parse(d);
    if (!event) return null;
    // Each event carries the delivery ID GitHub sent with it.
    assert.equal(event.deliveryId, d.headers["x-github-delivery"]);
    if (event.kind === "comment") {
      assert.ok(event.createdAt);
      delete event.createdAt;
    }
    const { deliveryId: _id, ...rest } = event;
    return rest;
  });
  const base = {
    connectionId: "conn-1",
    repoExternalId: String(repo.id),
    pr: pr.number,
    actor: "alice",
  };
  // Drafts, unlabels and edits are not acted on, so they parse to null.
  const expected: (HostEvent | null)[] = [
    { kind: "ping", connectionId: "conn-1" },
    { kind: "pull", ...base, action: "opened" },
    { kind: "pull", ...base, action: "pushed", after },
    null,
    { kind: "pull", ...base, action: "ready" },
    { kind: "pull", ...base, action: "labeled", label: "review" },
    null,
    null,
    { kind: "pull", ...base, action: "closed" },
    { kind: "pull", ...base, action: "reopened" },
    { kind: "comment", ...base, actorIsBot: false, body: "@diffbadger review" },
    {
      kind: "comment",
      ...base,
      actor: `${created.slug}[bot]`,
      actorIsBot: true,
      body: "Queued.",
    },
  ];
  assert.deepEqual(events, expected);

  const opened = receiver.deliveries[1];
  const tampered = Buffer.from(
    opened.body.toString("utf8").replace("alice", "mallory"),
  );
  assert.throws(
    () =>
      parseGitHubWebhook(
        opened.headers,
        tampered,
        created.webhookSecret,
        "conn-1",
      ),
    (e: unknown) => e instanceof HostError && e.status === 401,
  );
  assert.throws(
    () =>
      parseGitHubWebhook(opened.headers, opened.body, "wrong-secret", "conn-1"),
    HostError,
  );
  const unsigned = { ...opened.headers, "x-hub-signature-256": undefined };
  assert.throws(
    () =>
      parseGitHubWebhook(
        unsigned,
        opened.body,
        created.webhookSecret,
        "conn-1",
      ),
    /missing/,
  );

  const sign = (body: string) =>
    `sha256=${createHmac("sha256", "s").update(body).digest("hex")}`;
  const issueComment = JSON.stringify({
    action: "created",
    issue: { number: 7 },
    comment: { body: "hi" },
    repository: { id: 1 },
    sender: { login: "a", type: "User" },
  });
  assert.equal(
    parseGitHubWebhook(
      {
        "X-GitHub-Event": "issue_comment",
        "X-Hub-Signature-256": sign(issueComment),
      },
      Buffer.from(issueComment),
      "s",
      "c",
    ),
    null,
    "comments on plain issues are ignored",
  );
  const push = JSON.stringify({
    ref: "refs/heads/main",
    repository: { id: 1 },
  });
  assert.equal(
    parseGitHubWebhook(
      { "x-github-event": "push", "x-hub-signature-256": sign(push) },
      Buffer.from(push),
      "s",
      "c",
    ),
    null,
  );
});

test("reports hook status from App deliveries and redelivers for a test", async (t) => {
  const { fake, client, ref, repo, receiver } = await setup(t);
  const other = fake.createRepo({ owner: "acme", name: "other" });
  await fake.openPull({
    repo: other,
    title: "Elsewhere",
    author: "bob",
    head: "e",
    files: { "e.txt": "e\n" },
  });

  assert.deepEqual(await client.hookStatus(ref), { status: "unknown" });
  assert.deepEqual(await client.testHook(ref), {
    ok: false,
    detail:
      "No deliveries for this repository yet. Open or update a pull request to send one.",
  });

  const pr = await fake.openPull({
    repo,
    title: "Hook",
    author: "alice",
    head: "h",
    files: { "h.txt": "h\n" },
  });
  const ok = await client.hookStatus(ref);
  assert.equal(ok.status, "ok");
  assert.ok(ok.lastAt);

  receiver.setStatus(502);
  await fake.push(pr, { files: { "h2.txt": "h\n" } });
  assert.deepEqual(
    { ...(await client.hookStatus(ref)), lastAt: undefined },
    {
      status: "failing",
      lastAt: undefined,
      detail: "Last delivery returned 502",
    },
  );

  fake.failDeliveries(0);
  await fake.push(pr, { files: { "h3.txt": "h\n" } });
  assert.equal(
    (await client.hookStatus(ref)).detail,
    "Last delivery could not connect",
  );

  fake.failDeliveries(null);
  receiver.setStatus(200);
  const sent = receiver.deliveries.length;
  const original = fake.deliveriesFor(repo).at(-1)!;
  assert.deepEqual(await client.testHook(ref), {
    ok: true,
    detail: "Test delivery sent",
  });
  assert.equal(receiver.deliveries.length, sent + 1);
  const latest = fake.deliveriesFor(repo).at(-1);
  assert.equal(latest?.redelivery, true);
  assert.equal(latest?.statusCode, 200);
  // A redelivery keeps the original delivery ID, so a receiver can spot it.
  assert.equal(
    receiver.deliveries.at(-1)!.headers["x-github-delivery"],
    original.guid,
  );
  assert.equal((await client.hookStatus(ref)).status, "ok");
});

test("hook status looks past other repositories' deliveries, for a few pages", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const busy = fake.createRepo({ owner: "acme", name: "busy" });
  await fake.openPull({
    repo,
    title: "Quiet",
    author: "alice",
    head: "q",
    files: { "q.txt": "q\n" },
  });
  const noisy = await fake.openPull({
    repo: busy,
    title: "Noisy",
    author: "bob",
    head: "n",
    files: { "n.txt": "n\n" },
  });
  for (let i = 0; i < 3; i++)
    await fake.push(noisy, { files: { "n.txt": `n${i}\n` } });
  fake.setMaxPerPage(1);
  // The quiet repository's delivery is fifth newest, on the fifth page.
  assert.equal((await client.hookStatus(ref)).status, "ok");
  await fake.push(noisy, { files: { "n.txt": "more\n" } });
  // Now it is on the sixth page, past what is read.
  assert.deepEqual(await client.hookStatus(ref), { status: "unknown" });
});

test("lists conversation comments on the given pull requests for polling", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const one = await fake.openPull({
    repo,
    title: "One",
    author: "dev",
    head: "one",
    files: { "a.txt": FIVE_LINES.replace("two", "2") },
  });
  const two = await fake.openPull({
    repo,
    title: "Two",
    author: "dev",
    head: "two",
    files: { "a.txt": FIVE_LINES.replace("three", "3") },
  });
  const since = new Date().toISOString();
  await fake.comment(one, "dev", "@diffbadger review");
  await fake.comment(two, "other", "not asked for");
  await fake.comment(one, "helper[bot]", "beep", "Bot");
  const { comments: found } = await client.listComments(ref, since, [
    one.number,
  ]);
  assert.deepEqual(
    found.map((c) => [c.pr, c.actor, c.actorIsBot, c.body]),
    [
      [one.number, "dev", false, "@diffbadger review"],
      [one.number, "helper[bot]", true, "beep"],
    ],
  );
  assert.ok(found.every((c) => c.id && c.createdAt >= since));
  const later = new Date(Date.now() + 60_000).toISOString();
  assert.deepEqual(
    (await client.listComments(ref, later, [one.number])).comments,
    [],
  );
  // One paginated repo-wide call, not one per pull request.
  fake.setMaxPerPage(1);
  assert.equal(
    (await client.listComments(ref, since, [one.number, two.number])).comments
      .length,
    3,
  );
});

test("the manifest has no webhook or events when webhooks are off", () => {
  const m = githubManifest("http://10.0.0.5:3080/", "DiffBadger", {
    webhooks: false,
  });
  assert.equal("hook_attributes" in m, false);
  assert.equal("default_events" in m, false);
  assert.equal(
    m.redirect_url,
    "http://10.0.0.5:3080/api/github/manifest/callback",
  );
  assert.deepEqual(m.default_permissions, {
    contents: "read",
    pull_requests: "write",
    issues: "write",
    metadata: "read",
  });
});

test("listComments says when the host cut the list short", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const pull = await fake.openPull({
    repo,
    title: "Busy",
    author: "dev",
    head: "busy",
    files: { "a.txt": FIVE_LINES.replace("two", "2") },
  });
  const since = new Date(Date.now() - 1000).toISOString();
  for (let i = 0; i < 101; i++) await fake.comment(pull, "dev", `note ${i}`);
  fake.setMaxPerPage(1);
  const cut = await client.listComments(ref, since, [pull.number]);
  assert.equal(cut.truncated, true);
  assert.equal(cut.comments.length, 100);
  assert.equal(cut.comments[0].body, "note 0", "oldest first");
  assert.equal(cut.resumeAt, cut.comments.at(-1)!.createdAt);
  // Pages full of other pull requests' comments still move the cursor on.
  const others = await client.listComments(ref, since, [pull.number + 1]);
  assert.equal(others.truncated, true);
  assert.equal(others.comments.length, 0);
  assert.equal(others.resumeAt, cut.resumeAt);
  fake.setMaxPerPage(100);
  const whole = await client.listComments(ref, since, [pull.number]);
  assert.equal(whole.truncated, false);
  assert.equal(whole.comments.length, 101);
});

test("publication permission is checked again between GitHub comments", async (t) => {
  const { fake, client, ref, repo } = await setup(t);
  const pr = await fake.openPull({
    repo,
    title: "Edit",
    author: "dev",
    head: "edit",
    files: { "a.txt": "hi\n" },
  });
  const pull = await client.getPull(ref, pr.number);
  ref.beforeComment = () => {
    if (fake.commentsOn(pr).length) throw Error("Shadow enabled");
  };
  await assert.rejects(
    client.publish(
      ref,
      pull,
      {
        summary: "ok",
        inline: [{ key: "a", path: "a.txt", line: 1, body: "inline" }],
      },
      { inlineKeys: [] },
    ),
    /Shadow enabled/,
  );
  assert.equal(fake.reviewCommentsOn(pr).length, 0);
});
