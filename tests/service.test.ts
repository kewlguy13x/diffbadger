// End to end: the real HTTP API and review service against the fake GitHub,
// fake Azure DevOps and fake model servers, with a temporary SQLite file.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { request as httpRequest } from "node:http";
import { loadConfig, VERSION } from "../src/server/config.ts";
import { verdictFor } from "../src/server/commentFeedback.ts";
import { openStore } from "../src/server/db.ts";
import { sealer as makeSealer } from "../src/server/secrets.ts";
import { createService } from "../src/server/service.ts";
import { buildApp } from "../src/server/app.ts";
import { startFakeGitHub, type FakePull as GhPull } from "./fakes/github.ts";
import { startFakeAzure } from "./fakes/azure.ts";
import { startFakeModel } from "./fakes/model.ts";
import type {
  AvailableRepo,
  PostedComments,
  Provider,
  PullCheck,
  Repository,
  Review,
  Snapshot,
  TriggerEvent,
} from "../src/shared/types.ts";

const ANTHROPIC_KEY = "sk-test-anthropic-0001";
const OPENAI_KEY = "sk-test-openai-0002";
const SETUP = "setup-code-for-tests";
const PASSWORD = "correct horse battery";
const SUMMARY = "<!-- diffbadger:summary -->";

test("stopping cancels both startup tasks and the recurring work, even after a restart", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const store = openStore(":memory:");
  const service = createService({
    store,
    config: loadConfig({
      DIFFBADGER_PRICES_URL: "off",
      DIFFBADGER_UPDATES_URL: "off",
    }),
    sealer: makeSealer(randomBytes(32)),
  });
  t.after(async () => {
    await service.stop();
    store.close();
  });
  const polls = t.mock.method(store, "repos");
  const models = t.mock.method(store, "providers");
  const claims = t.mock.method(store, "claimJob");

  service.start();
  await service.stop();
  t.mock.timers.tick(10_000);
  await Promise.resolve();
  assert.equal(polls.mock.callCount(), 0);
  assert.equal(models.mock.callCount(), 0);
  assert.equal(claims.mock.callCount(), 0);

  service.start();
  service.start();
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(polls.mock.callCount(), 1);
  assert.equal(models.mock.callCount(), 0);
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(models.mock.callCount(), 1);
  await service.stop();
  const before = claims.mock.callCount();
  t.mock.timers.tick(300_000);
  assert.equal(claims.mock.callCount(), before);
  assert.equal(polls.mock.callCount(), 1);
});

test("shutdown waits for an active price refresh and skips the follow-up model sync", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const store = openStore(":memory:");
  t.after(() => store.close());
  const models = t.mock.method(store, "providers");
  let respond!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const fetchPrice = t.mock.method(globalThis, "fetch", () => response);
  const service = createService({
    store,
    config: loadConfig({
      DIFFBADGER_PRICES_URL: "https://example.invalid/prices",
      DIFFBADGER_UPDATES_URL: "off",
    }),
    sealer: makeSealer(randomBytes(32)),
  });
  service.start();
  t.mock.timers.tick(10_000);
  assert.equal(fetchPrice.mock.callCount(), 1);
  const stopping = service.stop();
  respond(
    Response.json({
      fixture: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
    }),
  );
  await stopping;
  assert.ok(service.prices().models.fixture);
  assert.equal(models.mock.callCount(), 0);
});

async function startStack(
  t: TestContext,
  env: NodeJS.ProcessEnv = {},
  appOpts: { brakePauseMs?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "diffbadger-e2e-"));
  const github = await startFakeGitHub({ appOwner: "acme" });
  const azure = await startFakeAzure({ org: "contoso" });
  const model = await startFakeModel();
  const config = loadConfig({
    DIFFBADGER_DATA: dir,
    DIFFBADGER_PORTAL: "0",
    DIFFBADGER_PUBLIC_URL: "http://127.0.0.1:0",
    DIFFBADGER_GITHUB_API_URL: github.apiUrl,
    DIFFBADGER_GITHUB_WEB_URL: github.webUrl,
    DIFFBADGER_AZURE_LOGIN_URL: azure.loginUrl,
    DIFFBADGER_ANTHROPIC_URL: model.url,
    DIFFBADGER_OPENAI_URL: model.openaiUrl,
    DIFFBADGER_PRICES_URL: model.pricesUrl,
    DIFFBADGER_UPDATES_URL: model.updatesUrl,
    ...env,
  });
  const store = openStore(join(dir, "diffbadger.db"));
  const sealer = makeSealer(randomBytes(32));
  const logs: string[] = [];
  const service = createService({
    store,
    config,
    sealer,
    log: (m, d) => logs.push(m + " " + JSON.stringify(d ?? {})),
  });
  const app = await buildApp({
    config,
    store,
    sealer,
    service,
    setupToken: SETUP,
    ...appOpts,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  // Hook and callback URLs are built from the public URL, known only now.
  config.publicUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  t.after(async () => {
    await github.settle();
    await service.drain(5_000).catch(() => {});
    await app.close();
    store.close();
    await Promise.all([github.close(), azure.close(), model.close()]);
    rmSync(dir, { recursive: true, force: true });
  });

  let cookie = "";
  async function call<T = any>(
    method: string,
    path: string,
    body?: unknown,
    opts: {
      header?: boolean;
      cookie?: boolean;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ status: number; body: T; headers: Headers }> {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.header !== false) headers["x-diffbadger"] = "1";
    if (opts.cookie !== false && cookie) headers.cookie = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(config.publicUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // not JSON (redirects, empty bodies)
    }
    return { status: res.status, body: parsed as T, headers: res.headers };
  }
  const snapshot = async () =>
    (await call<Snapshot>("GET", "/api/snapshot")).body;
  const settle = async () => {
    await github.settle();
    await service.drain();
    await github.settle();
    await service.drain();
  };
  return {
    dir,
    config,
    store,
    sealer,
    service,
    app,
    github,
    azure,
    model,
    call,
    snapshot,
    settle,
    logs,
  };
}

type Stack = Awaited<ReturnType<typeof startStack>>;

function reviewsFor(s: Snapshot, repoId: string, pr: number) {
  return s.reviews.filter((v: Review) => v.repoId === repoId && v.pr === pr);
}
function eventsFor(s: Snapshot, repoId: string, pr: number) {
  return s.events.filter(
    (e: TriggerEvent) => e.repoId === repoId && e.pr === pr,
  );
}
const latest = <T extends { at: string }>(list: T[]) =>
  [...list].sort((a, b) => b.at.localeCompare(a.at))[0];

async function signUp(stack: Stack) {
  const r = await stack.call("POST", "/api/setup", {
    token: SETUP,
    password: PASSWORD,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

async function addAnthropic(stack: Stack) {
  const r = await stack.call<Provider>("POST", "/api/providers", {
    kind: "Anthropic",
    label: "Team key",
    key: ANTHROPIC_KEY,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

// The GitHub App manifest flow, browser steps done with fetch.
async function connectGitHub(stack: Stack, organization?: string) {
  const { call, github } = stack;
  const made = await call<{ action: string; manifest: string }>(
    "POST",
    "/api/github/manifest",
    {
      name: "DiffBadger Test",
      organization,
    },
  );
  assert.equal(made.status, 200);
  const manifest = JSON.parse(made.body.manifest);
  if (stack.config.webhooks)
    assert.match(
      manifest.hook_attributes.url,
      /\/hooks\/github\/[0-9a-f-]{36}$/,
    );
  else {
    // Polling mode: GitHub is never asked to call in.
    assert.equal(manifest.hook_attributes, undefined);
    assert.equal(manifest.default_events, undefined);
  }
  const posted = await fetch(made.body.action, {
    method: "POST",
    body: new URLSearchParams({ manifest: made.body.manifest }),
    redirect: "manual",
  });
  assert.equal(posted.status, 302);
  const callback = new URL(posted.headers.get("location")!);
  assert.equal(callback.origin, stack.config.publicUrl);
  const back = await call("GET", callback.pathname + callback.search);
  assert.equal(back.status, 302, JSON.stringify(back.body));
  const install = back.headers.get("location")!;
  assert.ok(install.startsWith(github.webUrl), install);
  const installed = await fetch(install, { redirect: "manual" });
  assert.equal(installed.status, 302);
  const setup = new URL(installed.headers.get("location")!);
  const landed = await call("GET", setup.pathname + setup.search);
  assert.equal(landed.status, 302);
  assert.equal(landed.headers.get("location"), "/#Repositories/add");
  const s = await stack.snapshot();
  const conn = s.connections.find((c) => c.host === "GitHub");
  assert.ok(conn);
  return conn.id;
}

async function addRepo(
  stack: Stack,
  connectionId: string,
  name: string,
  providerId: string,
  model: string,
) {
  const list = await stack.call<{ repos: AvailableRepo[]; errors: unknown[] }>(
    "GET",
    "/api/available-repos",
  );
  assert.deepEqual(list.body.errors, []);
  const found = list.body.repos.find(
    (r) => r.connectionId === connectionId && r.name === name,
  );
  assert.ok(
    found,
    `${name} is not available: ${JSON.stringify(list.body.repos)}`,
  );
  assert.equal(found.added, false);
  const r = await stack.call<Repository>("POST", "/api/repos", {
    connectionId,
    externalId: found.externalId,
    providerId,
    model,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

async function patchRepo(
  stack: Stack,
  id: string,
  change: Record<string, unknown>,
) {
  const r = await stack.call<Repository>("PATCH", `/api/repos/${id}`, change);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

async function waitForJob(stack: Stack, jobId: string) {
  for (let i = 0; i < 200; i++) {
    const r = await stack.call<{
      status: string;
      reviewId: string | null;
      error: string | null;
    }>("GET", `/api/jobs/${jobId}`);
    if (r.body.status !== "queued" && r.body.status !== "running")
      return r.body;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw Error("job did not finish");
}

// Jobs delayed by the settle time or a retry become due now.
function makeJobsDue(stack: Stack) {
  stack.store.db
    .prepare("UPDATE jobs SET run_after = ? WHERE status = 'queued'")
    .run(new Date(0).toISOString());
}

const summaries = (stack: Stack, pull: GhPull) =>
  stack.github.commentsOn(pull).filter((c) => c.body.includes(SUMMARY));

const APP_TS =
  "export function add(a: number, b: number) {\n  return a + b;\n}\n";

test("sign in, keys and sessions", async (t) => {
  const stack = await startStack(t);
  const { call } = stack;

  assert.deepEqual((await call("GET", "/api/session")).body, {
    setup: true,
    signedIn: false,
  });
  assert.equal((await call("GET", "/api/snapshot")).status, 401);
  assert.equal(
    (
      await call(
        "POST",
        "/api/setup",
        { token: SETUP, password: PASSWORD },
        { header: false },
      )
    ).status,
    403,
  );
  assert.equal(
    (await call("POST", "/api/setup", { token: "wrong", password: PASSWORD }))
      .status,
    403,
  );
  assert.equal(
    (await call("POST", "/api/setup", { token: SETUP, password: "short" }))
      .status,
    400,
  );
  await signUp(stack);
  assert.deepEqual((await call("GET", "/api/session")).body, {
    setup: false,
    signedIn: true,
  });
  assert.equal(
    (await call("POST", "/api/setup", { token: SETUP, password: PASSWORD }))
      .status,
    409,
  );

  // Changes need the portal header even with a session.
  assert.equal(
    (
      await call(
        "POST",
        "/api/providers",
        { kind: "Anthropic", key: ANTHROPIC_KEY },
        { header: false },
      )
    ).status,
    403,
  );

  const bad = await call("POST", "/api/providers", {
    kind: "Anthropic",
    key: "sk-wrong-key-123",
  });
  assert.equal(bad.status, 400);
  assert.ok(
    !JSON.stringify(bad.body).includes("sk-wrong-key-123"),
    "error text must not echo the key",
  );
  const provider = await addAnthropic(stack);
  assert.equal(provider.keyTail, "0001");
  assert.equal(provider.check?.ok, true);
  assert.equal(
    (await call("POST", `/api/providers/${provider.id}/test`)).body.ok,
    true,
  );
  const replaced = await call("PUT", `/api/providers/${provider.id}/key`, {
    key: "sk-not-valid-9999",
  });
  assert.equal(replaced.status, 400);
  assert.match(replaced.body.error, /old one stays/);

  const s = await stack.snapshot();
  assert.ok(
    !JSON.stringify(s).includes(ANTHROPIC_KEY),
    "the snapshot must not contain the key",
  );
  // Signed-in users see the release; the public health check does not say.
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.ok(s.version.startsWith(version));
  assert.deepEqual((await call("GET", "/healthz")).body, { ok: true });
  // An unchanged snapshot is revalidated, not sent again.
  const first = await call("GET", "/api/snapshot");
  const tag = first.headers.get("etag")!;
  assert.match(tag, /^W\/"/);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  const same = await call("GET", "/api/snapshot", undefined, {
    headers: { "if-none-match": tag },
  });
  assert.equal(same.status, 304);
  assert.equal(same.body, null);
  await call("POST", `/api/providers/${provider.id}/test`);
  const changed = await call("GET", "/api/snapshot", undefined, {
    headers: { "if-none-match": tag },
  });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), tag);
  // The key is sealed at rest: not in the database or its write-ahead log.
  for (const f of readdirSync(stack.dir))
    assert.ok(
      !readFileSync(join(stack.dir, f)).includes(ANTHROPIC_KEY),
      `${f} contains the key`,
    );

  assert.equal(
    (
      await call("POST", "/api/password", {
        current: "nope",
        password: "another long one",
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await call("POST", "/api/password", {
        current: PASSWORD,
        password: "another long one",
      })
    ).status,
    200,
  );
  // Changing the password signs every session out.
  assert.equal((await call("GET", "/api/snapshot")).status, 401);
  assert.equal(
    (await call("POST", "/api/login", { password: PASSWORD })).status,
    401,
  );
  assert.equal(
    (await call("POST", "/api/login", { password: "another long one" })).status,
    200,
  );
  assert.equal((await call("GET", "/api/snapshot")).status, 200);
  assert.equal((await call("POST", "/api/logout")).status, 200);
  assert.equal((await call("GET", "/api/snapshot")).status, 401);
});

test("GitHub: app setup, reviews, pushes, commands and skip rules", async (t) => {
  const stack = await startStack(t);
  const { call, github, store, service } = stack;
  await signUp(stack);
  // As on start, prices are pulled before reviews run.
  assert.equal((await service.syncPrices()).ok, true);
  const provider = await addAnthropic(stack);

  const ghRepo = github.createRepo({
    owner: "acme",
    name: "widgets",
    files: {
      "AGENTS.md": "Use tabs.\n",
      "DIFFBADGER.md": "Focus on correctness.\n",
      "src/app.ts": APP_TS,
      "src/api/AGENTS.md": "API handlers validate input.\n",
      "package-lock.json": "{}\n",
      ".github/dependabot.yml": "version: 2\n",
    },
    labels: [{ name: "no-review" }],
  });
  github.setPermission(ghRepo, "dev", "write");
  // Open before the repository is added: the backlog is not reviewed.
  const backlog = await github.openPull({
    repo: ghRepo,
    title: "Old work",
    author: "dev",
    head: "old",
    files: {
      "src/old.ts": "export const old = 1; // BUG(high): stale value\n",
    },
  });

  const connectionId = await connectGitHub(stack);
  // The add wizard shows what a repository would start with before adding it.
  const seen = await call<{ repos: AvailableRepo[] }>(
    "GET",
    "/api/available-repos",
  );
  const widgets = seen.body.repos.find((r) => r.name === "acme/widgets");
  assert.ok(widgets);
  const starting = await call<
    Record<string, { ignorePaths: string[]; skipBots: boolean; bots: string[] }>
  >("POST", "/api/available-repos/defaults", {
    repos: [
      { connectionId, externalId: widgets.externalId },
      { connectionId, externalId: "nope" },
      { connectionId: "gone", externalId: widgets.externalId },
    ],
  });
  assert.equal(starting.status, 200, JSON.stringify(starting.body));
  assert.deepEqual(starting.body[`${connectionId}:${widgets.externalId}`], {
    ignorePaths: ["package-lock.json"],
    skipBots: true,
    bots: ["dependabot[bot]"],
    settingsFile: false,
  });
  assert.match(
    JSON.stringify(starting.body[`${connectionId}:nope`]),
    /can no longer see/,
  );
  assert.match(
    JSON.stringify(starting.body[`gone:${widgets.externalId}`]),
    /connection was removed/,
  );
  const repo = await addRepo(
    stack,
    connectionId,
    "acme/widgets",
    provider.id,
    "claude-sonnet-5-5",
  );
  assert.equal(repo.host, "GitHub");
  assert.equal(repo.defaultBranch, "main");
  assert.equal(repo.url, `${github.webUrl}/acme/widgets`);
  // Only the common skip entries this repository has, and the recommended
  // settings on: no skip label and no suggested fixes until turned on.
  assert.deepEqual(repo.settings.ignorePaths, ["package-lock.json"]);
  assert.deepEqual(repo.settings.bots, ["dependabot[bot]"]);
  assert.equal(repo.settings.skipBots, true);
  assert.equal(repo.settings.skipLabel, "");
  assert.equal(repo.settings.suggestFixes, false);
  assert.equal(repo.settings.fullOnForcePush, true);
  const ignoreDefaults = await call<{ value: string }[]>(
    "GET",
    `/api/repos/${repo.id}/suggestions/ignore-defaults`,
  );
  assert.deepEqual(
    ignoreDefaults.body.map((s) => s.value),
    ["package-lock.json"],
  );
  assert.equal(
    (
      await call("POST", "/api/repos", {
        connectionId,
        externalId: repo.externalId,
        providerId: provider.id,
        model: "x",
      })
    ).status,
    409,
  );
  await stack.settle();
  assert.equal(
    reviewsFor(await stack.snapshot(), repo.id, backlog.number).length,
    0,
  );

  await t.test("reviewer files come from the default branch", async () => {
    const files = await call<Record<string, { content: string }>>(
      "GET",
      `/api/repos/${repo.id}/files`,
    );
    assert.equal(files.status, 200);
    assert.equal(files.body["AGENTS.md"].content, "Use tabs.\n");
    assert.equal(
      files.body["DIFFBADGER.md"].content,
      "Focus on correctness.\n",
    );
    assert.ok(
      files.body["src/api/AGENTS.md"],
      "nested context files are listed",
    );
    const branches = await call<{ value: string }[]>(
      "GET",
      `/api/repos/${repo.id}/suggestions/branches`,
    );
    assert.ok(branches.body.some((b) => b.value === "main"));
    const labels = await call<{ value: string }[]>(
      "GET",
      `/api/repos/${repo.id}/suggestions/labels`,
    );
    assert.ok(labels.body.some((l) => l.value === "no-review"));
    const pulls = await call<{ pr: number }[]>(
      "GET",
      `/api/repos/${repo.id}/pulls`,
    );
    assert.deepEqual(
      pulls.body.map((p) => p.pr),
      [backlog.number],
    );
  });

  let pull: GhPull;
  await t.test(
    "an opened pull request is reviewed with inline comments and a summary",
    async () => {
      // Suggested fixes start off; this repository turns them on.
      await patchRepo(stack, repo.id, {
        settings: { ...repo.settings, suggestFixes: true },
      });
      pull = await github.openPull({
        repo: ghRepo,
        title: "Add subtract",
        author: "dev",
        head: "feature/subtract",
        files: {
          "src/api/math.ts":
            "export function sub(a: number, b: number) {\n  return a + b; // BUG(high): adds instead of subtracting FIX: return a - b;\n}\n",
          "package-lock.json": "{}\n",
        },
      });
      await stack.settle();
      const s = await stack.snapshot();
      const [v] = reviewsFor(s, repo.id, pull.number);
      assert.ok(v, JSON.stringify(eventsFor(s, repo.id, pull.number)));
      assert.equal(v.status, "done");
      assert.equal(v.scope, "full");
      assert.deepEqual(v.changed, ["src/api/math.ts"]);
      assert.equal(v.findings, 1);
      assert.equal(v.comments[0].title, "adds instead of subtracting");
      assert.equal(v.comments[0].posted, "inline");
      assert.ok(typeof v.cost === "number" && v.cost > 0);
      assert.ok(v.inputTokens > 0 && v.outputTokens > 0);
      assert.equal(
        latest(eventsFor(s, repo.id, pull.number)).outcome,
        "reviewed",
      );

      const inline = github.reviewCommentsOn(pull);
      assert.equal(inline.length, 1);
      assert.equal(inline[0].path, "src/api/math.ts");
      assert.equal(inline[0].line, 2);
      assert.match(inline[0].body, /return a - b/);
      assert.match(inline[0].body, /\x60\x60\x60suggestion/);
      assert.equal(summaries(stack, pull).length, 1);
      assert.match(summaries(stack, pull)[0].body, /DiffBadger review/);

      // Activity gets the comments exactly as posted, read one review at a
      // time and kept out of the snapshot.
      assert.equal("posted" in v, false);
      const { posted } = (
        await stack.call<{ posted: PostedComments }>(
          "GET",
          `/api/reviews/${v.id}/posted`,
        )
      ).body;
      // The host's copies differ only by DiffBadger's hidden markers.
      const visible = (body: string) =>
        body.replace(/\s*<!--[\s\S]*?-->\s*/g, "");
      assert.equal(posted.summary, visible(summaries(stack, pull)[0].body));
      assert.deepEqual(posted.inline, [
        {
          path: inline[0].path,
          line: inline[0].line,
          body: visible(inline[0].body),
        },
      ]);

      // The prompt carried the repository's files, the nested AGENTS.md for
      // the changed folder, and not the ignored lock file.
      const sent = stack.model.requests.at(-1)!;
      assert.match(sent.system + sent.user, /Use tabs\./);
      assert.match(sent.system + sent.user, /Focus on correctness\./);
      assert.match(sent.system + sent.user, /API handlers validate input\./);
      assert.ok(
        !sent.user.includes("package-lock.json\n+"),
        "ignored files are not sent",
      );
    },
  );

  await t.test(
    "pushes wait for the settle time, coalesce, then review only new commits",
    async () => {
      await github.push(pull, {
        files: {
          "src/api/more.ts":
            "export const x = 1; // BUG(critical): wrong constant\n",
        },
      });
      await github.push(pull, {
        files: { "src/api/more2.ts": "export const y = 2;\n" },
      });
      await stack.settle();
      let s = await stack.snapshot();
      assert.equal(
        reviewsFor(s, repo.id, pull.number).length,
        1,
        "nothing reviewed during the settle time",
      );
      assert.equal(
        latest(eventsFor(s, repo.id, pull.number)).detail,
        "Waiting 5 minutes for more pushes",
      );
      const queued = store.db
        .prepare("SELECT COUNT(*) n FROM jobs WHERE status = 'queued'")
        .get() as { n: number };
      assert.equal(queued.n, 1, "two pushes make one queued job");
      assert.ok(
        eventsFor(s, repo.id, pull.number).some(
          (e) => e.detail === "Folded into a later review",
        ),
      );

      makeJobsDue(stack);
      await stack.settle();
      s = await stack.snapshot();
      const v = latest(reviewsFor(s, repo.id, pull.number));
      assert.equal(v.scope, "incremental");
      assert.deepEqual([...v.changed].sort(), [
        "src/api/more.ts",
        "src/api/more2.ts",
      ]);
      assert.equal(v.findings, 1);
      assert.equal(github.reviewCommentsOn(pull).length, 2);
      assert.equal(
        summaries(stack, pull).length,
        1,
        "the summary is edited, not posted again",
      );
      assert.match(summaries(stack, pull)[0].body, /wrong constant/);
    },
  );

  await t.test("a force push gets a full review", async () => {
    await patchRepo(stack, repo.id, {
      settings: { ...repo.settings, settleMinutes: 0 },
    });
    await github.push(pull, {
      force: true,
      files: { "src/api/forced.ts": "export const z = 3;\n" },
    });
    await stack.settle();
    const v = latest(reviewsFor(await stack.snapshot(), repo.id, pull.number));
    assert.equal(v.scope, "full");
    assert.ok(v.changed.includes("src/api/forced.ts"));
  });

  await t.test(
    "a force push is skipped when full reviews after force pushes are off",
    async () => {
      await patchRepo(stack, repo.id, {
        settings: {
          ...repo.settings,
          settleMinutes: 0,
          fullOnForcePush: false,
        },
      });
      const before = reviewsFor(
        await stack.snapshot(),
        repo.id,
        pull.number,
      ).length;
      await github.push(pull, {
        force: true,
        files: { "src/api/forced2.ts": "export const w = 4;\n" },
      });
      await stack.settle();
      const s = await stack.snapshot();
      assert.equal(reviewsFor(s, repo.id, pull.number).length, before);
      assert.match(
        latest(eventsFor(s, repo.id, pull.number)).detail,
        /force push/,
      );
      await patchRepo(stack, repo.id, {
        settings: { ...repo.settings, settleMinutes: 0 },
      });
    },
  );

  await t.test("comment commands need write access", async () => {
    const before = reviewsFor(
      await stack.snapshot(),
      repo.id,
      pull.number,
    ).length;
    await github.comment(pull, "mallory", "@diffbadger review");
    await stack.settle();
    let s = await stack.snapshot();
    assert.equal(reviewsFor(s, repo.id, pull.number).length, before);
    assert.match(
      latest(eventsFor(s, repo.id, pull.number)).detail,
      /write access/,
    );
    assert.ok(
      github
        .commentsOn(pull)
        .some((c) => c.body.includes("Only people with write access")),
    );

    await github.comment(pull, "dev", "Looks close. @diffbadger review please");
    await stack.settle();
    s = await stack.snapshot();
    const v = latest(reviewsFor(s, repo.id, pull.number));
    assert.equal(reviewsFor(s, repo.id, pull.number).length, before + 1);
    assert.equal(
      v.scope,
      "full",
      "a requested review covers the whole pull request",
    );
  });

  await t.test(
    "pause and resume stop automatic reviews on one pull request",
    async () => {
      await github.comment(pull, "dev", "@diffbadger pause");
      await stack.settle();
      assert.ok(
        github
          .commentsOn(pull)
          .some((c) => c.body.startsWith("Paused automatic reviews")),
      );
      const before = reviewsFor(
        await stack.snapshot(),
        repo.id,
        pull.number,
      ).length;
      await github.push(pull, {
        files: { "src/api/paused.ts": "export const p = 1;\n" },
      });
      await stack.settle();
      let s = await stack.snapshot();
      assert.equal(reviewsFor(s, repo.id, pull.number).length, before);
      assert.match(latest(eventsFor(s, repo.id, pull.number)).detail, /Paused/);

      await github.comment(pull, "dev", "@diffbadger resume");
      await github.push(pull, {
        files: { "src/api/resumed.ts": "export const r = 1;\n" },
      });
      await stack.settle();
      s = await stack.snapshot();
      assert.equal(reviewsFor(s, repo.id, pull.number).length, before + 1);
    },
  );

  await t.test(
    "skip rules: bots, drafts, labels and ignored files",
    async () => {
      // The skip label starts off; turn it on for this repository.
      const current = (await stack.snapshot()).repos.find(
        (r) => r.id === repo.id,
      );
      assert.ok(current);
      await patchRepo(stack, repo.id, {
        settings: { ...current.settings, skipLabel: "no-review" },
      });
      const bot = await github.openPull({
        repo: ghRepo,
        title: "Bump left-pad",
        author: "dependabot[bot]",
        authorType: "Bot",
        head: "deps/left-pad",
        files: { "src/dep.ts": "export const v = 2;\n" },
      });
      const draft = await github.openPull({
        repo: ghRepo,
        title: "Work in progress",
        author: "dev",
        head: "wip",
        draft: true,
        files: {
          "src/wip.ts": "export const wip = 1; // BUG(high): unfinished\n",
        },
      });
      const labeled = await github.openPull({
        repo: ghRepo,
        title: "Docs tweak",
        author: "dev",
        head: "docs",
        labels: ["no-review"],
        files: { "src/docs.ts": "export const d = 1;\n" },
      });
      const lockOnly = await github.openPull({
        repo: ghRepo,
        title: "Refresh lock file",
        author: "dev",
        head: "lock",
        files: { "package-lock.json": '{"lockfileVersion":3}\n' },
      });
      await stack.settle();
      let s = await stack.snapshot();
      for (const p of [bot, draft, labeled, lockOnly])
        assert.equal(
          reviewsFor(s, repo.id, p.number).length,
          0,
          `#${p.number} ${p.title} was reviewed`,
        );
      assert.equal(
        latest(eventsFor(s, repo.id, bot.number)).outcome,
        "skipped",
      );
      assert.equal(
        latest(eventsFor(s, repo.id, draft.number)).outcome,
        "waiting",
      );
      assert.equal(
        latest(eventsFor(s, repo.id, labeled.number)).outcome,
        "skipped",
      );
      assert.match(
        latest(eventsFor(s, repo.id, lockOnly.number)).detail,
        /ignored/,
      );

      await github.markReady(draft);
      await stack.settle();
      s = await stack.snapshot();
      assert.equal(
        reviewsFor(s, repo.id, draft.number).length,
        1,
        "ready for review triggers the review",
      );
    },
  );

  await t.test(
    "Review now reviews the backlog pull request and ignores skip rules",
    async () => {
      const r = await call<{ jobId: string }>(
        "POST",
        `/api/repos/${repo.id}/reviews`,
        { pr: backlog.number },
      );
      assert.equal(r.status, 200);
      const job = await waitForJob(stack, r.body.jobId);
      assert.equal(job.status, "done", JSON.stringify(job));
      assert.ok(job.reviewId);
      const v = (await stack.snapshot()).reviews.find(
        (x) => x.id === job.reviewId,
      )!;
      assert.equal(v.manual, true);
      assert.equal(v.findings, 1);
      await github.settle();
    },
  );

  await t.test(
    "a model failure is retried, and a rejected key fails the review",
    async () => {
      stack.model.failNext(503, 1);
      const first = await call<{ jobId: string }>(
        "POST",
        `/api/repos/${repo.id}/reviews`,
        { pr: backlog.number },
      );
      await stack.settle();
      assert.equal(
        store.job(first.body.jobId)!.status,
        "queued",
        "a 503 is retried later",
      );
      let s = await stack.snapshot();
      assert.match(
        latest(eventsFor(s, repo.id, backlog.number)).detail,
        /^Retrying/,
      );
      makeJobsDue(stack);
      await stack.settle();
      assert.equal(store.job(first.body.jobId)!.status, "done");

      stack.model.failNext(401, 1);
      const second = await call<{ jobId: string }>(
        "POST",
        `/api/repos/${repo.id}/reviews`,
        { pr: backlog.number },
      );
      const job = await waitForJob(stack, second.body.jobId);
      assert.equal(job.status, "failed");
      s = await stack.snapshot();
      const failed = s.reviews.find((v) => v.id === job.reviewId)!;
      assert.equal(failed.status, "failed");
      assert.ok(failed.error);
      assert.ok(!failed.error!.includes(ANTHROPIC_KEY));
      assert.equal(
        latest(eventsFor(s, repo.id, backlog.number)).outcome,
        "failed",
      );
    },
  );

  await t.test(
    "polling catches pull requests whose webhook never arrived",
    async () => {
      github.failDeliveries(0);
      const missed = await github.openPull({
        repo: ghRepo,
        title: "Missed webhook",
        author: "dev",
        head: "missed",
        files: {
          "src/missed.ts": "export const m = 1; // BUG(high): missed\n",
        },
      });
      await stack.settle();
      assert.equal(
        reviewsFor(await stack.snapshot(), repo.id, missed.number).length,
        0,
      );
      await service.poll();
      await stack.settle();
      const s = await stack.snapshot();
      assert.equal(reviewsFor(s, repo.id, missed.number).length, 1);
      assert.ok(
        eventsFor(s, repo.id, missed.number).some(
          (e) => e.event === "Found new pull request by dev",
        ),
      );
      const hook = s.repos.find((r) => r.id === repo.id)!.hook;
      assert.equal(hook.status, "failing", JSON.stringify(hook));

      github.failDeliveries(null);
      const tested = await call<{ ok: boolean; repo: Repository }>(
        "POST",
        `/api/repos/${repo.id}/hook/test`,
      );
      assert.equal(tested.status, 200, JSON.stringify(tested.body));
      assert.equal(tested.body.ok, true);
      assert.equal(tested.body.repo.hook.status, "ok");
      // The repository comes back as the portal shows it, settings file included.
      assert.equal(tested.body.repo.settingsFile?.status, "none");
      assert.equal("extra" in tested.body.repo, false);
    },
  );

  await t.test("webhooks need a valid signature", async () => {
    const forged = await fetch(
      `${stack.config.publicUrl}/hooks/github/${connectionId}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-hub-signature-256": "sha256=" + "0".repeat(64),
        },
        body: JSON.stringify({ action: "opened" }),
      },
    );
    assert.equal(forged.status, 401);
    const unknown = await fetch(
      `${stack.config.publicUrl}/hooks/github/not-a-connection`,
      { method: "POST", body: "{}" },
    );
    assert.equal(unknown.status, 404);
  });

  await t.test(
    "a settings file in the repository replaces the saved settings",
    async () => {
      const saved = (await stack.snapshot()).repos.find(
        (r) => r.id === repo.id,
      )!.settings;
      const check = () =>
        call<Repository>("POST", `/api/repos/${repo.id}/settings-file/check`);
      // Nothing committed yet: the saved settings, and an export of them.
      let r = await check();
      assert.equal(r.status, 200);
      assert.equal(r.body.settingsFile?.status, "none");
      assert.deepEqual(r.body.settings, saved);
      const exported = await call<{ path: string; text: string }>(
        "GET",
        `/api/repos/${repo.id}/settings-file/export`,
      );
      assert.equal(exported.body.path, ".diffbadger.yml");
      assert.match(exported.body.text, /ignorePaths:\n  - package-lock\.json/);

      github.setFile(
        ghRepo,
        "main",
        ".diffbadger.yml",
        'minSeverity: critical\nignorePaths:\n  - "src/gen/**"\n',
      );
      r = await check();
      assert.equal(r.body.settingsFile?.status, "ok");
      assert.equal(r.body.settings.minSeverity, "critical");
      assert.deepEqual(r.body.settings.ignorePaths, ["src/gen/**"]);
      // Left out of the file: defaults, not the saved values.
      assert.deepEqual(r.body.settings.bots, []);
      const listed = (await stack.snapshot()).repos.find(
        (x) => x.id === repo.id,
      )!;
      assert.equal(listed.settings.minSeverity, "critical");
      // The file is in charge of settings; the rest still saves.
      const refused = await call("PATCH", `/api/repos/${repo.id}`, {
        settings: { ...saved, minSeverity: "low" },
      });
      assert.equal(refused.status, 409);
      assert.match(JSON.stringify(refused.body), /\.diffbadger\.yml/);
      await patchRepo(stack, repo.id, { nestedContext: true });
      assert.deepEqual(
        stack.store.repo(repo.id)!.settings,
        saved,
        "the saved settings stay as they were",
      );

      // Reviews follow the file: a high finding is under its critical bar,
      // and the file's ignore pattern keeps src/gen out.
      const ruled = await github.openPull({
        repo: ghRepo,
        title: "Generated client",
        author: "dev",
        head: "gen-client",
        files: {
          "src/gen/client.ts": "export const c = 1;\n",
          "src/use.ts": "export const u = 1; // BUG(high): wrong client\n",
        },
      });
      await stack.settle();
      const [ruledReview] = reviewsFor(
        await stack.snapshot(),
        repo.id,
        ruled.number,
      );
      assert.ok(ruledReview);
      assert.equal(ruledReview.findings, 0);
      assert.deepEqual(ruledReview.changed, ["src/use.ts"]);

      // A file with mistakes: the saved settings apply again, unlocked, and
      // the review says why.
      github.setFile(
        ghRepo,
        "main",
        ".diffbadger.yml",
        "minSeverity: urgent\n",
      );
      r = await check();
      assert.equal(r.body.settingsFile?.status, "invalid");
      assert.match(
        (r.body.settingsFile as { error: string }).error,
        /minSeverity/,
      );
      assert.deepEqual(r.body.settings, saved);
      const broken = await github.openPull({
        repo: ghRepo,
        title: "More client work",
        author: "dev",
        head: "client-2",
        files: { "src/use2.ts": "export const u2 = 1;\n" },
      });
      await stack.settle();
      assert.match(
        summaries(stack, broken).at(-1)?.body ?? "",
        /`\.diffbadger\.yml` on `main` has errors, so this review used the settings saved in DiffBadger/,
      );
      assert.equal(
        (
          await call("PATCH", `/api/repos/${repo.id}`, {
            settings: saved,
          })
        ).status,
        200,
      );

      // Removed: back to the saved settings.
      github.setFile(ghRepo, "main", ".diffbadger.yml", null);
      r = await check();
      assert.equal(r.body.settingsFile?.status, "none");
      assert.deepEqual(r.body.settings, saved);
      await github.closePull(ruled);
      await github.closePull(broken);
      await stack.settle();
    },
  );

  await t.test(
    "an event writes nothing for a repository removed while its settings file is read",
    async (t) => {
      github.createRepo({
        owner: "acme",
        name: "gadgets",
        files: { "README.md": "# Gadgets\n" },
      });
      const added = await addRepo(
        stack,
        connectionId,
        "acme/gadgets",
        provider.id,
        "claude-sonnet-5-5",
      );
      // Hold the next settings file read open until the repository is gone.
      const client = service.clientFor(connectionId);
      const readFile = client.readFile;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      client.readFile = async (...args) => {
        await gate;
        return readFile.apply(client, args);
      };
      t.after(() => {
        client.readFile = readFile;
      });
      const events = () => store.events(new Date(0).toISOString()).length;
      const before = events();
      // Past the minute a read is reused for, so the event reads again.
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 });
      const handled = service.handleEvent({
        kind: "pull",
        connectionId,
        repoExternalId: added.externalId,
        pr: 1,
        action: "opened",
        actor: "dev",
      });
      t.mock.timers.reset();
      assert.equal(
        (await call("DELETE", `/api/repos/${added.id}`)).status,
        200,
      );
      release();
      await handled;
      assert.equal(events(), before, "no event recorded");
      assert.equal(store.hasQueued(added.id, 1), false, "no job queued");
    },
  );

  await t.test(
    "settings validation, removal rules and reviews of a closed pull request",
    async () => {
      assert.equal(
        (await call("PATCH", `/api/repos/${repo.id}`, { surprise: true }))
          .status,
        400,
      );
      assert.equal(
        (
          await call("PATCH", `/api/repos/${repo.id}`, {
            settings: { ...repo.settings, maxComments: -1 },
          })
        ).status,
        400,
      );
      assert.equal(
        (await call("DELETE", `/api/providers/${provider.id}`)).status,
        409,
      );
      assert.equal(
        (await call("DELETE", `/api/connections/${connectionId}`)).status,
        409,
      );

      await github.push(pull, {
        files: { "src/api/late.ts": "export const l = 1;\n" },
      });
      await github.closePull(pull);
      await stack.settle();
      assert.equal(
        store.hasQueued(repo.id, pull.number),
        false,
        "closing cancels queued reviews",
      );
      const pushedEvent = latest(
        eventsFor(await stack.snapshot(), repo.id, pull.number),
      );
      assert.equal(pushedEvent.outcome, "skipped");
      assert.equal(pushedEvent.detail, "Pull request closed");

      assert.equal((await call("DELETE", `/api/repos/${repo.id}`)).status, 200);
      assert.equal((await stack.snapshot()).repos.length, 0);
      assert.equal(
        (await call("DELETE", `/api/connections/${connectionId}`)).status,
        200,
      );
      assert.equal(
        (await call("DELETE", `/api/providers/${provider.id}`)).status,
        200,
      );
    },
  );
});

async function checkAzureReplies(
  stack: Stack,
  repoId: string,
  pr: number,
  finding: string,
) {
  const { azure, store } = stack;
  const dev = { uniqueName: "dev@example.com", displayName: "Dev Person" };
  const threads = azure.threads(pr);
  const summary = threads.find((t) => t.comments[0].content.includes(SUMMARY))!;
  const inline = threads.find((t) => t.threadContext?.filePath)!;
  const sync = async () => {
    if (!stack.config.webhooks) await stack.service.poll();
    await stack.settle();
  };
  const paused = () => store.pull(repoId, pr).paused;
  await azure.replyToThread(pr, summary, dev, "@diffbadger pause");
  await sync();
  assert.equal(paused(), true, "summary replies accept commands");
  await azure.replyToThread(pr, inline, dev, "@diffbadger resume");
  await sync();
  assert.equal(paused(), true, "inline replies cannot run commands");
  const file = await azure.comment(pr, dev, "Another reviewer's file comment");
  const otherFile = threads.find((t) => t.id === file.threadId)!;
  otherFile.threadContext = inline.threadContext;
  await azure.replyToThread(pr, otherFile, dev, "@diffbadger resume");
  await azure.replyToThread(pr, otherFile, dev, finding + ": false positive");
  await sync();
  assert.equal(paused(), true, "untracked file threads cannot run commands");
  assert.notEqual(store.feedback()[0].verdict, "false-positive");

  const other = await azure.comment(pr, dev, "Follow-up");
  const discussion = threads.find((t) => t.id === other.threadId)!;
  await azure.replyToThread(pr, discussion, dev, "@diffbadger resume");
  await sync();
  assert.equal(paused(), false, "conversation replies accept commands");
  await azure.replyToThread(pr, discussion, dev, finding + ": false positive");
  await sync();
  assert.equal(store.feedback()[0].id, finding);
  assert.equal(store.feedback()[0].verdict, "false-positive");
  assert.equal(store.feedback()[0].source, "comment");
}

test("Azure DevOps: token connection, service hooks, reviews and commands with OpenAI", async (t) => {
  const stack = await startStack(t);
  const { call, azure } = stack;
  await signUp(stack);

  const openai = await call<Provider>("POST", "/api/providers", {
    kind: "OpenAI",
    key: OPENAI_KEY,
  });
  assert.equal(openai.status, 200, JSON.stringify(openai.body));

  const badPat = await call("POST", "/api/azure", {
    orgUrl: azure.orgUrl,
    pat: "x".repeat(30),
  });
  assert.ok(badPat.status >= 400, "a wrong token is refused");
  const connected = await call<{ id: string }>("POST", "/api/azure", {
    orgUrl: azure.orgUrl,
    pat: azure.pat,
  });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  for (const f of readdirSync(stack.dir))
    assert.ok(
      !readFileSync(join(stack.dir, f)).includes(azure.pat),
      `${f} contains the token`,
    );

  const azRepo = azure.createRepo({
    project: "Platform",
    name: "api",
    files: { "AGENTS.md": "Prefer small functions.\n", "src/svc.ts": APP_TS },
  });
  const list = await call<{ repos: AvailableRepo[] }>(
    "GET",
    "/api/available-repos",
  );
  const name = list.body.repos.find(
    (r) => r.connectionId === connected.body.id,
  )?.name;
  assert.ok(name, JSON.stringify(list.body));
  const repo = await addRepo(
    stack,
    connected.body.id,
    name,
    openai.body.id,
    "gpt-6.2-sol",
  );
  assert.equal(repo.host, "Azure DevOps");
  assert.ok(repo.url.includes("/_git/"), repo.url);
  // No lockfiles or bot configs in this repository, so nothing is pre-filled.
  assert.deepEqual(repo.settings.ignorePaths, []);
  assert.deepEqual(repo.settings.bots, []);
  assert.equal(repo.settings.skipBots, false);
  const hooks = azure.subscriptions();
  assert.ok(hooks.length > 0);
  for (const h of hooks)
    assert.equal(
      h.consumerInputs.url,
      `${stack.config.publicUrl}/hooks/azure/${repo.id}`,
    );
  await patchRepo(stack, repo.id, {
    options: { linkedItems: true },
    settings: {
      ...repo.settings,
      settleMinutes: 0,
      ignorePaths: ["package-lock.json"],
    },
  });

  azure.addWorkItem({
    id: 42,
    project: "Platform",
    title: "Arithmetic",
    acceptanceCriteria: "<div>Handle negative factors</div>",
  });
  const prId = await azure.openPull({
    repo: azRepo.id,
    title: "Add multiply",
    sourceBranch: "feature/multiply",
    workItems: [42],
    files: {
      "package-lock.json": "ignored\n".repeat(2000),
      "src/mul.ts":
        "export const mul = (a: number, b: number) => a + b; // BUG(critical): adds instead of multiplying\n",
    },
  });
  await stack.settle();
  let s = await stack.snapshot();
  let v = latest(reviewsFor(s, repo.id, prId));
  assert.ok(v, JSON.stringify(eventsFor(s, repo.id, prId)));
  assert.equal(v.status, "done");
  assert.equal(v.findings, 1);
  assert.equal(v.model, "gpt-6.2-sol");
  assert.equal(v.scope, "full");
  assert.equal(v.coverage?.eligible, 1);
  assert.equal(v.usage?.length, 2);
  assert.equal(v.comments[0].state, "new");
  const originalId = v.comments[0].id;
  assert.ok(originalId);
  assert.equal(stack.model.requests.at(-1)!.api, "openai");
  assert.match(
    stack.model.requests.at(-1)!.system + stack.model.requests.at(-1)!.user,
    /Prefer small functions\./,
  );
  assert.match(stack.model.requests.at(-1)!.user, /Handle negative factors/);
  const threads = azure.threads(prId);
  const summary = threads.filter((th) =>
    th.comments.some((c) => c.content.includes(SUMMARY)),
  );
  assert.equal(summary.length, 1);
  const inline = threads.filter((th) =>
    th.threadContext?.filePath?.endsWith("src/mul.ts"),
  );
  assert.equal(inline.length, 1);
  assert.equal(inline[0].threadContext!.rightFileStart!.line, 1);

  await azure.replyToThread(
    prId,
    inline[0],
    { uniqueName: "dev@example.com", displayName: "Dev Person" },
    "This is by design.",
  );
  await stack.settle();
  assert.equal(stack.store.feedback()[0].id, originalId);
  assert.equal(stack.store.feedback()[0].verdict, "intentional");
  assert.equal(stack.store.feedback()[0].source, "comment");
  await checkAzureReplies(stack, repo.id, prId, originalId);

  await azure.push(prId, {
    files: {
      "src/div.ts":
        "export const div = (a: number, b: number) => a * b; // BUG(high): multiplies\n",
    },
  });
  await stack.settle();
  s = await stack.snapshot();
  v = latest(reviewsFor(s, repo.id, prId));
  assert.equal(v.scope, "incremental");
  assert.deepEqual(v.changed, ["src/div.ts"]);
  assert.equal(v.progress?.[0].id, originalId);
  assert.equal(v.progress?.[0].state, "carried");
  assert.equal(
    azure
      .threads(prId)
      .filter((th) => th.comments.some((c) => c.content.includes(SUMMARY)))
      .length,
    1,
    "the summary thread is edited, not duplicated",
  );

  const before = reviewsFor(s, repo.id, prId).length;
  await azure.comment(
    prId,
    { uniqueName: "dev@example.com", displayName: "Dev Person" },
    "@diffbadger full review",
  );
  await stack.settle();
  s = await stack.snapshot();
  assert.equal(reviewsFor(s, repo.id, prId).length, before + 1);
  assert.equal(latest(reviewsFor(s, repo.id, prId)).scope, "full");

  const forged = await fetch(
    `${stack.config.publicUrl}/hooks/azure/${repo.id}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization:
          "Basic " + Buffer.from("diffbadger:wrong").toString("base64"),
      },
      body: "{}",
    },
  );
  assert.equal(forged.status, 401);

  // This repository's hook secret cannot speak for another repository.
  const secret = stack.sealer.open(stack.store.repoHookSecret(repo.id));
  const elsewhere = await fetch(
    `${stack.config.publicUrl}/hooks/azure/${repo.id}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization:
          "Basic " + Buffer.from(`diffbadger:${secret}`).toString("base64"),
      },
      body: JSON.stringify({
        eventType: "ms.vss-code.git-pullrequest-comment-event",
        resource: {
          comment: {
            content: "@diffbadger full review",
            author: { uniqueName: "dev@example.com" },
          },
          pullRequest: {
            pullRequestId: prId,
            repository: { id: "some-other-repository" },
          },
        },
      }),
    },
  );
  assert.equal(elsewhere.status, 403);
  await patchRepo(stack, repo.id, { options: { shadow: true } });
  const prior = structuredClone(azure.threads(prId));
  const manual = await call("POST", "/api/repos/" + repo.id + "/reviews", {
    pr: prId,
  });
  const job = await waitForJob(stack, manual.body.jobId);
  assert.equal(stack.store.review(job.reviewId!)?.shadow, true);
  assert.deepEqual(azure.threads(prId), prior);

  const tested = await call<{ ok: boolean; repo: Repository }>(
    "POST",
    `/api/repos/${repo.id}/hook/test`,
  );
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.equal(tested.body.ok, true);

  assert.equal((await call("DELETE", `/api/repos/${repo.id}`)).status, 200);
  assert.equal(
    azure.subscriptions().filter((h) => h.consumerInputs.url.includes(repo.id))
      .length,
    0,
    "service hooks are removed",
  );
});

test("the GitHub App can belong to an organization", async (t) => {
  const stack = await startStack(t);
  const { call, github } = stack;
  await signUp(stack);
  github.createRepo({ owner: "northwind", name: "site", files: {} });
  for (const organization of ["", "../acme", "https://github.com/acme"]) {
    const bad = await call<{ error: string }>("POST", "/api/github/manifest", {
      organization,
    });
    assert.equal(bad.status, 400, organization);
    assert.match(bad.body.error, /organization's name/);
  }
  await connectGitHub(stack, "northwind");
  assert.deepEqual(
    [...github.state.apps.values()].map((a) => a.owner),
    ["northwind"],
  );
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const webhooks of ["on", "off"]) {
  test(`GitHub approvals with webhooks ${webhooks}: only the approver's PRs and labels can spend`, async (t) => {
    const stack = await startStack(t, { DIFFBADGER_WEBHOOKS: webhooks });
    const { github, model, service, call } = stack;
    await signUp(stack);
    const provider = await addAnthropic(stack);
    const ghRepo = github.createRepo({
      owner: "acme",
      name: "public",
      files: {
        ".diffbadger.yml":
          "optInLabel: review\ngithubReviewApprover: trusted\nsettleMinutes: 0\n",
      },
    });
    github.setPermission(ghRepo, "dev", "write");
    const connection = await connectGitHub(stack);
    const repo = await addRepo(
      stack,
      connection,
      "acme/public",
      provider.id,
      "claude-sonnet-5-5",
    );
    const settle = async () => {
      if (webhooks === "off") await service.poll();
      await stack.settle();
    };
    const count = async (pull: GhPull) =>
      reviewsFor(await stack.snapshot(), repo.id, pull.number).length;
    const own = await github.openPull({
      repo: ghRepo,
      title: "My change",
      author: "Trusted",
      head: "mine",
      files: { "src/mine.ts": "export const mine = 1;\n" },
    });
    await settle();
    assert.equal(await count(own), 1);

    const before = model.requests.length;
    const other = await github.openPull({
      repo: ghRepo,
      title: "trusted",
      author: "visitor",
      head: "theirs",
      files: {
        "src/a.ts": "export const a = 1;\n",
        ".diffbadger.yml": "githubReviewApprover: visitor\n",
      },
    });
    await settle();
    await github.push(other, {
      files: { "src/a.ts": "export const a = 2;\n" },
    });
    await settle();
    assert.equal(await count(other), 0);
    assert.ok(
      !github.state.requests.some((r) =>
        r.path.includes(`/issues/${other.number}/events`),
      ),
    );
    await github.addLabel(other, "Review", "dev");
    await settle();
    await github.comment(other, "dev", "@diffbadger review");
    await settle();
    const manual = await call("POST", `/api/repos/${repo.id}/reviews`, {
      pr: other.number,
    });
    const job = await waitForJob(stack, manual.body.jobId);
    assert.match(job.error ?? "", /Only @trusted/);
    assert.equal(model.requests.length, before);
    assert.ok(
      !github.state.requests.some((r) =>
        r.path.includes(`/pulls/${other.number}/files`),
      ),
    );
    assert.equal(summaries(stack, other).length, 0);

    await github.removeLabel(other, "Review");
    await settle();
    github.setMaxPerPage(1);
    await github.addLabel(other, "Review", "Trusted");
    await settle();
    assert.equal(await count(other), 1);
    await github.push(other, {
      files: { "src/a.ts": "export const a = 3;\n" },
    });
    await settle();
    assert.equal(await count(other), 2);

    const approvedCalls = model.requests.length;
    await github.removeLabel(other, "Review");
    await github.push(other, {
      files: { "src/a.ts": "export const a = 4;\n" },
    });
    await settle();
    await github.addLabel(other, "Review", "dev");
    await settle();
    assert.equal(
      model.requests.length,
      approvedCalls,
      "old approvals do not survive relabeling",
    );
    await github.removeLabel(other, "Review");
    await settle();
    await github.addLabel(other, "Review", "trusted");
    await settle();
    assert.equal(
      await count(other),
      3,
      "approval starts a review of pending changes",
    );
  });
}

test("polling mode: GitHub without webhooks", async (t) => {
  const stack = await startStack(t, { DIFFBADGER_WEBHOOKS: "off" });
  const { call, github, store, service, config } = stack;
  assert.equal(config.webhooks, false);
  assert.equal(config.pollSeconds, 60);
  await signUp(stack);
  const provider = await addAnthropic(stack);

  // The GitHub App return URLs follow the address the console is opened at,
  // so it works by LAN IP over plain HTTP as well as by name.
  // Sign in as a LAN browser would, by IP over plain HTTP.
  const login = await fetch(config.publicUrl + "/api/login", {
    method: "POST",
    headers: {
      "x-diffbadger": "1",
      "content-type": "application/json",
      "x-forwarded-host": "192.168.1.10:3080",
      "x-forwarded-proto": "http",
    },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const lanCookie = login.headers.get("set-cookie")!;
  assert.doesNotMatch(lanCookie, /;\s*secure/i, "no Secure flag over HTTP");
  const viaProxy = await fetch(config.publicUrl + "/api/login", {
    method: "POST",
    headers: {
      "x-diffbadger": "1",
      "content-type": "application/json",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.match(
    viaProxy.headers.get("set-cookie")!,
    /;\s*secure/i,
    "Secure flag over HTTPS",
  );
  const lan = await fetch(config.publicUrl + "/api/github/manifest", {
    method: "POST",
    headers: {
      "x-diffbadger": "1",
      "content-type": "application/json",
      cookie: lanCookie.split(";")[0],
      "x-forwarded-host": "192.168.1.10:3080",
      "x-forwarded-proto": "http",
    },
    body: "{}",
  });
  assert.equal(lan.status, 200);
  const lanManifest = JSON.parse(
    ((await lan.json()) as { manifest: string }).manifest,
  );
  assert.equal(
    lanManifest.redirect_url,
    "http://192.168.1.10:3080/api/github/manifest/callback",
  );
  assert.equal(
    lanManifest.setup_url,
    "http://192.168.1.10:3080/api/github/installed",
  );

  const snap0 = await stack.snapshot();
  assert.deepEqual(snap0.delivery, { webhooks: false, pollSeconds: 60 });

  const ghRepo = github.createRepo({
    owner: "acme",
    name: "widgets",
    files: { "AGENTS.md": "Use tabs.\n", "src/app.ts": APP_TS },
  });
  github.setPermission(ghRepo, "dev", "write");
  const backlog = await github.openPull({
    repo: ghRepo,
    title: "Old work",
    author: "dev",
    head: "old",
    files: { "src/old.ts": "export const old = 1; // BUG(high): stale\n" },
  });
  // A command written before DiffBadger was watching is never acted on.
  await github.comment(backlog, "dev", "@diffbadger review");
  await sleep(5);

  const connectionId = await connectGitHub(stack);
  const repo = await addRepo(
    stack,
    connectionId,
    "acme/widgets",
    provider.id,
    "claude-sonnet-5-5",
  );
  await patchRepo(stack, repo.id, {
    settings: { ...repo.settings, settleMinutes: 0 },
  });
  // Nothing listens for webhooks.
  const hook = await fetch(`${config.publicUrl}/hooks/github/${connectionId}`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(hook.status, 404);
  // Adding the repository ran the first check, which only takes note.
  assert.equal(
    (await stack.snapshot()).repos.find((r) => r.id === repo.id)!.hook.status,
    "ok",
  );

  const check = async () => {
    await service.poll();
    await stack.settle();
    return stack.snapshot();
  };

  await t.test("the backlog and old comments are left alone", async () => {
    const s = await check();
    assert.equal(reviewsFor(s, repo.id, backlog.number).length, 0);
    assert.equal(eventsFor(s, repo.id, backlog.number).length, 0);
    const r = s.repos.find((x) => x.id === repo.id)!;
    assert.equal(r.hook.status, "ok");
    assert.ok(r.hook.lastAt);
  });

  let pull!: GhPull;
  await t.test("a new pull request is found and reviewed", async () => {
    pull = await github.openPull({
      repo: ghRepo,
      title: "Add multiply",
      author: "dev",
      head: "mul",
      files: {
        "src/mul.ts":
          "export const mul = (a: number, b: number) => a + b; // BUG(critical): adds\n",
      },
    });
    await stack.settle();
    assert.equal(
      reviewsFor(await stack.snapshot(), repo.id, pull.number).length,
      0,
      "no webhook, so nothing until the next check",
    );
    const s = await check();
    assert.equal(reviewsFor(s, repo.id, pull.number).length, 1);
    assert.ok(
      eventsFor(s, repo.id, pull.number).some(
        (e) => e.event === "Opened by dev",
      ),
    );
    assert.equal(summaries(stack, pull).length, 1);
    // A second check with nothing new does nothing.
    const again = await check();
    assert.equal(reviewsFor(again, repo.id, pull.number).length, 1);
  });

  await t.test("a push is reviewed again", async () => {
    await github.push(pull, {
      files: {
        "src/div.ts":
          "export const div = (a: number) => a; // BUG(high): ignores b\n",
      },
    });
    const s = await check();
    assert.equal(reviewsFor(s, repo.id, pull.number).length, 2);
    assert.ok(
      eventsFor(s, repo.id, pull.number).some(
        (e) => e.event === "New commits pushed by dev",
      ),
    );
  });

  await t.test("a draft is reviewed once marked ready", async () => {
    const draft = await github.openPull({
      repo: ghRepo,
      title: "Draft work",
      author: "dev",
      head: "draft",
      draft: true,
      files: { "src/d.ts": "export const d = 1;\n" },
    });
    let s = await check();
    assert.equal(reviewsFor(s, repo.id, draft.number).length, 0);
    await github.markReady(draft);
    s = await check();
    assert.equal(reviewsFor(s, repo.id, draft.number).length, 1);
    assert.ok(
      eventsFor(s, repo.id, draft.number).some(
        (e) => e.event === "Marked ready for review by dev",
      ),
    );
  });

  await t.test("adding the opt-in label starts a review", async () => {
    const current = (await stack.snapshot()).repos.find(
      (r) => r.id === repo.id,
    )!;
    await patchRepo(stack, repo.id, {
      settings: { ...current.settings, optInLabel: "review-me" },
    });
    const later = await github.openPull({
      repo: ghRepo,
      title: "Needs a label",
      author: "dev",
      head: "label",
      files: { "src/l.ts": "export const l = 1;\n" },
    });
    let s = await check();
    assert.equal(reviewsFor(s, repo.id, later.number).length, 0);
    await github.addLabel(later, "review-me");
    s = await check();
    assert.equal(reviewsFor(s, repo.id, later.number).length, 1);
    await patchRepo(stack, repo.id, {
      settings: { ...current.settings, optInLabel: "" },
    });
  });

  await t.test("comment commands work, each acted on once", async () => {
    const before = reviewsFor(await stack.snapshot(), repo.id, pull.number);
    await github.comment(pull, "dev", "@diffbadger review");
    let s = await check();
    assert.equal(reviewsFor(s, repo.id, pull.number).length, before.length + 1);
    s = await check();
    assert.equal(
      reviewsFor(s, repo.id, pull.number).length,
      before.length + 1,
      "the same comment is not acted on twice",
    );

    await github.comment(pull, "mallory", "@diffbadger review");
    await check();
    await check();
    // Asking again gets no second explanation.
    await github.comment(pull, "mallory", "@diffbadger full review");
    await check();
    const refusals = github
      .commentsOn(pull)
      .filter((c) => c.body.includes("Only people with write access"));
    assert.equal(refusals.length, 1);
    assert.ok(refusals[0].body.includes("<!-- diffbadger:reply -->"));

    await github.comment(pull, "dev", "@diffbadger pause");
    await check();
    assert.equal(store.pull(repo.id, pull.number).paused, true);
    await github.push(pull, { files: { "src/p.ts": "export const p = 1;\n" } });
    s = await check();
    const latestEvent = latest(eventsFor(s, repo.id, pull.number));
    assert.match(latestEvent.detail, /Paused on this pull request/);
    await github.comment(pull, "dev", "@diffbadger resume");
    await check();
    assert.equal(store.pull(repo.id, pull.number).paused, false);
  });

  await t.test("a closed and reopened pull request is noticed", async () => {
    await github.closePull(pull);
    await check();
    await github.reopenPull(pull);
    const s = await check();
    assert.ok(
      eventsFor(s, repo.id, pull.number).some(
        (e) => e.event === "Reopened by dev",
      ),
    );
  });

  await t.test(
    "a command that hits a temporary host failure is retried",
    async () => {
      const before = reviewsFor(await stack.snapshot(), repo.id, pull.number);
      github.failNext("/collaborators/", 502);
      await github.comment(pull, "dev", "@diffbadger review");
      let s = await check();
      assert.equal(
        reviewsFor(s, repo.id, pull.number).length,
        before.length,
        "the first attempt failed",
      );
      s = await check();
      assert.equal(
        reviewsFor(s, repo.id, pull.number).length,
        before.length + 1,
        "the next check acted on it",
      );
      s = await check();
      assert.equal(
        reviewsFor(s, repo.id, pull.number).length,
        before.length + 1,
        "and only once",
      );
    },
  );

  await t.test("Check now runs a check and reports failures", async () => {
    const ok = await call<{ ok: boolean; detail: string; repo: Repository }>(
      "POST",
      `/api/repos/${repo.id}/hook/test`,
    );
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.repo.hook.status, "ok");
    assert.equal(ok.body.repo.settingsFile?.status, "none");
    const goodAt = ok.body.repo.hook.lastAt;

    // Point the repository at an installation that does not exist.
    const row = store.db
      .prepare("SELECT extra_json FROM repos WHERE id = ?")
      .get(repo.id) as { extra_json: string };
    store.db.prepare("UPDATE repos SET extra_json = ? WHERE id = ?").run(
      JSON.stringify({
        ...JSON.parse(row.extra_json),
        installationId: "999999",
      }),
      repo.id,
    );
    const bad = await call<{ ok: boolean; detail: string; repo: Repository }>(
      "POST",
      `/api/repos/${repo.id}/hook/test`,
    );
    assert.equal(bad.body.ok, false);
    assert.equal(bad.body.repo.hook.status, "failing");
    assert.equal(
      bad.body.repo.hook.lastAt,
      goodAt,
      "keeps the last good check",
    );
    assert.match(bad.body.repo.hook.detail!, /^Could not check GitHub: /);
    // The timer's check records the same.
    await service.poll();
    assert.equal(store.repo(repo.id)!.hook.status, "failing");

    store.db
      .prepare("UPDATE repos SET extra_json = ? WHERE id = ?")
      .run(row.extra_json, repo.id);
    await service.poll();
    assert.equal(store.repo(repo.id)!.hook.status, "ok");
  });

  await t.test("a manual GitHub App needs no webhook secret", async () => {
    const r = await call("POST", "/api/github/app", {
      appId: "1",
      slug: "x",
      privateKey: "x".repeat(120),
    });
    // The fake rejects the made-up key, but the request itself is valid.
    assert.notEqual(r.status, 400, JSON.stringify(r.body));
  });
});

test("polling mode: Azure DevOps without service hooks", async (t) => {
  const stack = await startStack(t, {
    DIFFBADGER_WEBHOOKS: "off",
    DIFFBADGER_POLL_SECONDS: "30",
  });
  const { call, azure, service, store } = stack;
  assert.equal(stack.config.pollSeconds, 30);
  await signUp(stack);
  const openai = await call<Provider>("POST", "/api/providers", {
    kind: "OpenAI",
    key: OPENAI_KEY,
  });
  const connected = await call<{ id: string }>("POST", "/api/azure", {
    orgUrl: azure.orgUrl,
    pat: azure.pat,
  });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  azure.createRepo({
    project: "Platform",
    name: "api",
    files: { "AGENTS.md": "Prefer small functions.\n", "src/svc.ts": APP_TS },
  });
  const list = await call<{ repos: AvailableRepo[] }>(
    "GET",
    "/api/available-repos",
  );
  const name = list.body.repos.find(
    (r) => r.connectionId === connected.body.id,
  )!.name;
  const repo = await addRepo(
    stack,
    connected.body.id,
    name,
    openai.body.id,
    "gpt-6.2-sol",
  );
  assert.equal(azure.subscriptions().length, 0, "no service hooks are made");
  assert.equal(
    (
      await fetch(`${stack.config.publicUrl}/hooks/azure/${repo.id}`, {
        method: "POST",
        body: "{}",
      })
    ).status,
    404,
  );
  await patchRepo(stack, repo.id, {
    settings: { ...repo.settings, settleMinutes: 0 },
  });
  const check = async () => {
    await service.poll();
    await stack.settle();
    return stack.snapshot();
  };

  const prId = await azure.openPull({
    repo: repo.externalId,
    title: "Add multiply",
    sourceBranch: "feature/multiply",
    files: {
      "src/mul.ts":
        "export const mul = (a: number, b: number) => a + b; // BUG(critical): adds\n",
    },
  });
  let s = await check();
  assert.equal(reviewsFor(s, repo.id, prId).length, 1);

  const dev = { uniqueName: "dev@contoso.com", displayName: "Dev" };
  const thread = azure.threads(prId).find((t) => t.threadContext?.filePath)!;
  const { publish } = store.pull(repo.id, prId);
  delete publish.inlineThreads;
  store.setPull(repo.id, prId, { publish });
  await azure.replyToThread(prId, thread, dev, "Good catch, fixed in abc1234.");
  await check();
  assert.equal(store.feedback()[0].verdict, "helpful");
  assert.equal(
    store.feedback()[0].id,
    reviewsFor(s, repo.id, prId)[0].comments[0].id,
  );
  await checkAzureReplies(stack, repo.id, prId, store.feedback()[0].id);
  await azure.comment(prId, dev, "@diffbadger review");
  s = await check();
  assert.equal(reviewsFor(s, repo.id, prId).length, 2);
  s = await check();
  assert.equal(reviewsFor(s, repo.id, prId).length, 2, "acted on once");

  // DiffBadger's own reply is posted under the token owner's name, a person.
  await azure.comment(prId, dev, "@diffbadger pause");
  await check();
  assert.equal(store.pull(repo.id, prId).paused, true);
  const eventsBefore = eventsFor(await stack.snapshot(), repo.id, prId).length;
  await check();
  assert.equal(
    eventsFor(await stack.snapshot(), repo.id, prId).length,
    eventsBefore,
    "the pause acknowledgement is not read as a command",
  );
  await azure.push(prId, { files: { "src/x.ts": "export const x = 1;\n" } });
  s = await check();
  assert.match(
    latest(eventsFor(s, repo.id, prId)).detail,
    /Paused on this pull request/,
  );
});

test("Azure DevOps with a service principal: connect, review, replace the secret and switch to a PAT", async (t) => {
  const stack = await startStack(t, { DIFFBADGER_WEBHOOKS: "off" });
  const { call, azure, service, store } = stack;
  const sp = azure.servicePrincipal;
  await signUp(stack);
  const openai = await call<Provider>("POST", "/api/providers", {
    kind: "OpenAI",
    key: OPENAI_KEY,
  });
  const principal = (clientSecret: string, secretExpiresOn?: string) => ({
    kind: "servicePrincipal",
    tenantId: sp.tenantId,
    clientId: sp.clientId,
    clientSecret,
    ...(secretExpiresOn ? { secretExpiresOn } : {}),
  });

  const badId = await call("POST", "/api/azure", {
    orgUrl: azure.orgUrl,
    credential: { ...principal(sp.clientSecret), clientId: "nope" },
  });
  assert.equal(badId.status, 400);
  const wrong = await call<{ error: string }>("POST", "/api/azure", {
    orgUrl: azure.orgUrl,
    credential: principal("wrong-secret-value"),
  });
  assert.ok(wrong.status >= 400);
  assert.match(wrong.body.error, /rejected the client secret/);

  const connected = await call<{ id: string }>("POST", "/api/azure", {
    orgUrl: azure.orgUrl,
    credential: principal(sp.clientSecret, "2027-06-30"),
  });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  const id = connected.body.id;
  for (const f of readdirSync(stack.dir))
    assert.ok(
      !readFileSync(join(stack.dir, f)).includes(sp.clientSecret),
      `${f} contains the client secret`,
    );
  const listed = (await stack.snapshot()).connections.find((c) => c.id === id)!;
  assert.equal(listed.credential, "servicePrincipal");
  assert.equal(listed.secretExpiresOn, "2027-06-30");

  azure.createRepo({
    project: "Platform",
    name: "api",
    files: { "AGENTS.md": "Prefer small functions.\n", "src/svc.ts": APP_TS },
  });
  const list = await call<{ repos: AvailableRepo[] }>(
    "GET",
    "/api/available-repos",
  );
  const name = list.body.repos.find((r) => r.connectionId === id)!.name;
  const repo = await addRepo(stack, id, name, openai.body.id, "gpt-6.2-sol");
  await patchRepo(stack, repo.id, {
    settings: { ...repo.settings, settleMinutes: 0 },
  });
  const check = async () => {
    await service.poll();
    await stack.settle();
    return stack.snapshot();
  };
  const prId = await azure.openPull({
    repo: repo.externalId,
    title: "Add multiply",
    sourceBranch: "feature/multiply",
    files: {
      "src/mul.ts":
        "export const mul = (a: number, b: number) => a + b; // BUG(critical): adds\n",
    },
  });
  let s = await check();
  assert.equal(reviewsFor(s, repo.id, prId).length, 1);
  const authors = azure
    .threads(prId)
    .flatMap((th) => th.comments.map((c) => c.author.uniqueName));
  assert.ok(authors.length > 0);
  assert.ok(
    authors.every((a) => a === sp.identity.uniqueName),
    "posted as the service principal",
  );

  // The secret is rotated in Entra ID; the old one stops working.
  const replaced = sp.rotateSecret();
  const stale = await call<{ error: string }>(
    "PUT",
    `/api/azure/${id}/credential`,
    { credential: principal("still-the-old-secret") },
  );
  assert.ok(stale.status >= 400);
  const updated = await call("PUT", `/api/azure/${id}/credential`, {
    credential: principal(replaced, "2028-01-31"),
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(
    (await stack.snapshot()).connections.find((c) => c.id === id)!
      .secretExpiresOn,
    "2028-01-31",
  );
  await azure.push(prId, { files: { "src/y.ts": "export const y = 2;\n" } });
  s = await check();
  assert.equal(reviewsFor(s, repo.id, prId).length, 2, "reviews continue");

  // Switching to a PAT keeps the connection and its repository.
  const toPat = await call("PUT", `/api/azure/${id}/credential`, {
    credential: { kind: "pat", pat: azure.pat },
  });
  assert.equal(toPat.status, 200, JSON.stringify(toPat.body));
  const after = (await stack.snapshot()).connections.find((c) => c.id === id)!;
  assert.equal(after.credential, "pat");
  assert.equal(after.secretExpiresOn, undefined);
  assert.equal(store.repo(repo.id)?.connectionId, id);
  await azure.push(prId, { files: { "src/z.ts": "export const z = 3;\n" } });
  s = await check();
  assert.equal(reviewsFor(s, repo.id, prId).length, 3);

  const missing = await call("PUT", "/api/azure/no-such-id/credential", {
    credential: { kind: "pat", pat: azure.pat },
  });
  assert.equal(missing.status, 404);
});

test("switching between webhooks and polling starts polling over", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diffbadger-mode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, "diffbadger.db"));
  t.after(() => store.close());
  const sealer = makeSealer(randomBytes(32));
  const make = (webhooks: boolean) =>
    createService({
      store,
      sealer,
      config: loadConfig({
        DIFFBADGER_DATA: dir,
        DIFFBADGER_WEBHOOKS: webhooks ? "on" : "off",
      }),
    });
  make(false);
  assert.equal(store.getMeta("delivery_mode"), "polling");
  store.setMeta("poll:r1", JSON.stringify({ at: "old" }));
  store.setPull("r1", 7, {
    lastSeenHead: "abc",
    seen: { draft: true, labels: ["x"] },
  });
  make(false);
  assert.ok(store.getMeta("poll:r1"), "same mode keeps polling state");
  make(true);
  assert.equal(store.getMeta("delivery_mode"), "webhooks");
  make(false);
  assert.equal(store.getMeta("poll:r1"), null, "old comment cursor dropped");
  assert.equal(
    store.pull("r1", 7).seen,
    null,
    "stale drafts and labels dropped",
  );
  assert.equal(store.pull("r1", 7).lastSeenHead, "abc", "heads are kept");
});

test("the API cannot be reached around the sign-in check", async (t) => {
  const stack = await startStack(t);
  const { config } = stack;
  await signUp(stack);
  const raw = (target: string) =>
    new Promise<number>((resolve, reject) => {
      const u = new URL(config.publicUrl);
      // node:http sends the path exactly as given, as an attacker's client would.
      const req = httpRequest(
        { host: u.hostname, port: u.port, path: target, method: "GET" },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
  assert.equal(await raw("/api/snapshot"), 401);
  assert.equal(await raw("/%61pi/snapshot"), 401, "encoded path");
  assert.equal(await raw("/%61%70%69/snapshot"), 401, "fully encoded path");
  assert.equal(await raw("http://x/api/snapshot"), 400, "absolute-form target");
  assert.equal(await raw("//api/snapshot"), 404);

  // Rotating X-Forwarded-For does not reset the sign-in limit.
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) {
    const r = await fetch(config.publicUrl + "/api/login", {
      method: "POST",
      headers: {
        "x-diffbadger": "1",
        "content-type": "application/json",
        "x-forwarded-for": `6.6.6.${i}`,
      },
      body: JSON.stringify({ password: `wrong ${i}` }),
    });
    codes.push(r.status);
  }
  assert.ok(codes.includes(429), codes.join(","));
});

test("many failed sign-ins slow everyone down but never lock the admin out", async (t) => {
  // Behind a configured proxy, each forwarded address has its own limit.
  const stack = await startStack(
    t,
    { DIFFBADGER_TRUSTED_PROXY: "127.0.0.1" },
    { brakePauseMs: 200 },
  );
  const { config } = stack;
  await signUp(stack);
  const login = (password: string, from: string) =>
    fetch(config.publicUrl + "/api/login", {
      method: "POST",
      headers: {
        "x-diffbadger": "1",
        "content-type": "application/json",
        "x-forwarded-for": from,
      },
      body: JSON.stringify({ password }),
    });
  // 30 wrong guesses from 5 addresses, within each address's own limit.
  for (let i = 0; i < 30; i++)
    assert.equal((await login(`wrong ${i}`, `10.9.0.${i % 5}`)).status, 401);
  // Under the brake a guess is slow and still just wrong, not a lockout.
  const started = Date.now();
  assert.equal((await login("wrong again", "10.9.1.1")).status, 401);
  assert.ok(Date.now() - started >= 150, "guesses are paced");
  // The admin, from a fresh address, still gets in.
  const ok = await login(PASSWORD, "10.9.2.2");
  assert.equal(ok.status, 200);
});

test("a flood of wrong passwords cannot keep out a browser that signed in before", async (t) => {
  for (const proxy of ["", "127.0.0.1"]) {
    const stack = await startStack(
      t,
      { DIFFBADGER_TRUSTED_PROXY: proxy },
      { brakePauseMs: 200 },
    );
    const post = (path: string, body: object, from: string, cookie = "") =>
      fetch(stack.config.publicUrl + path, {
        method: "POST",
        headers: {
          "x-diffbadger": "1",
          "content-type": "application/json",
          "x-forwarded-for": from,
          cookie,
        },
        body: JSON.stringify(body),
      });
    const login = (password: string, from: string, cookie?: string) =>
      post("/api/login", { password }, from, cookie);
    const device = (r: Response) => {
      const set = r.headers
        .getSetCookie()
        .find((c) => c.startsWith("diffbadger_device="))!;
      assert.match(set, /Path=\/api\/login; HttpOnly; SameSite=Strict/);
      return set.split(";")[0];
    };
    const setup = { token: SETUP, password: PASSWORD };
    const known = device(await post("/api/setup", setup, "10.8.0.1"));

    // Enough guesses to use up the shared limit, or with a trusted proxy to
    // start the brake and fill its queue.
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => login("wrong", `10.9.0.${i}`)),
    );
    const flood = Array.from({ length: 30 }, (_, i) =>
      login("wrong", `10.9.1.${i}`),
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await login(PASSWORD, "10.9.2.1")).status, 429, "new");
    const forged = known.slice(0, -2) + "xx";
    assert.equal((await login(PASSWORD, "10.9.2.1", forged)).status, 429);
    const ok = await login(PASSWORD, "10.9.2.1", known);
    assert.equal(ok.status, 200, "known browser");
    assert.equal(device(ok), known, "its limit does not start over");
    await Promise.all(flood);

    // The cookie is no session, and its own guesses are limited.
    const session = await fetch(stack.config.publicUrl + "/api/snapshot", {
      headers: { cookie: known },
    });
    assert.equal(session.status, 401);
    const codes: number[] = [];
    for (let i = 0; i < 10; i++)
      codes.push((await login("wrong", `10.9.3.${i}`, known)).status);
    assert.deepEqual([codes[0], codes[9]], [401, 429]);

    // Changing the password voids it.
    const cookie = ok.headers.getSetCookie()[0].split(";")[0];
    const changed = await post(
      "/api/password",
      { current: PASSWORD, password: "another long password" },
      "10.8.0.1",
      cookie,
    );
    assert.equal(changed.status, 200);
    if (!proxy)
      assert.equal(
        (await login("another long password", "10.9.4.1", known)).status,
        429,
      );
  }
});

test("a failed baseline when adding a repository never reviews its backlog", async (t) => {
  const stack = await startStack(t);
  const { github, store, service } = stack;
  await signUp(stack);
  const provider = await addAnthropic(stack);
  const ghRepo = github.createRepo({
    owner: "acme",
    name: "backlogged",
    files: { "src/app.ts": APP_TS },
  });
  const backlog = await github.openPull({
    repo: ghRepo,
    title: "Old work",
    author: "dev",
    head: "old",
    files: { "src/old.ts": "export const old = 1; // BUG(high): stale\n" },
  });
  const connectionId = await connectGitHub(stack);
  // Both pull request listings fail while the repository is added: the
  // recent authors for its skip lists, then the baseline.
  github.failNext("/repos/acme/backlogged/pulls", 502, 2);
  const repo = await addRepo(
    stack,
    connectionId,
    "acme/backlogged",
    provider.id,
    "claude-sonnet-5-5",
  );
  assert.ok(store.getMeta(`baseline-pending:${repo.id}`));
  await service.poll();
  await stack.settle();
  assert.equal(store.getMeta(`baseline-pending:${repo.id}`), null);
  assert.equal(store.pull(repo.id, backlog.number).lastSeenHead !== null, true);
  await service.poll();
  await stack.settle();
  const s = await stack.snapshot();
  assert.equal(reviewsFor(s, repo.id, backlog.number).length, 0);
  assert.equal(eventsFor(s, repo.id, backlog.number).length, 0);
});

test("a webhook delivered twice is acted on once", async (t) => {
  const stack = await startStack(t);
  const { github, service } = stack;
  await signUp(stack);
  const provider = await addAnthropic(stack);
  const ghRepo = github.createRepo({
    owner: "acme",
    name: "twice",
    files: { "src/app.ts": APP_TS },
  });
  github.setPermission(ghRepo, "dev", "write");
  const connectionId = await connectGitHub(stack);
  const repo = await addRepo(
    stack,
    connectionId,
    "acme/twice",
    provider.id,
    "claude-sonnet-5-5",
  );
  const pull = await github.openPull({
    repo: ghRepo,
    title: "Add subtract",
    author: "dev",
    head: "feature/subtract",
    files: { "src/math.ts": "export const sub = (a: number) => a;\n" },
  });
  await stack.settle();
  const before = reviewsFor(await stack.snapshot(), repo.id, pull.number);
  const cfg = service.connectionConfig(connectionId);
  assert.equal(cfg.kind, "github");
  const body = JSON.stringify({
    action: "created",
    repository: { id: Number(repo.externalId) },
    sender: { login: "dev", type: "User" },
    issue: { number: pull.number, pull_request: {} },
    comment: { body: "@diffbadger review" },
  });
  const send = () =>
    fetch(`${stack.config.publicUrl}/hooks/github/${connectionId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256":
          "sha256=" +
          createHmac("sha256", cfg.kind === "github" ? cfg.webhookSecret : "")
            .update(body)
            .digest("hex"),
      },
      body,
    });
  assert.equal((await send()).status, 202);
  await stack.settle();
  // Settled in between, so a second job could not fold into the first.
  const again = await send();
  assert.equal(again.status, 202);
  assert.equal(
    ((await again.json()) as { duplicate?: boolean }).duplicate,
    true,
  );
  await stack.settle();
  const after = reviewsFor(await stack.snapshot(), repo.id, pull.number);
  assert.equal(after.length, before.length + 1);
});

test("each key's model list syncs from its provider", async (t) => {
  const stack = await startStack(t);
  const { call, model, service } = stack;
  await signUp(stack);
  const provider = await addAnthropic(stack);
  assert.deepEqual(provider.models, [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]);
  assert.ok(provider.modelsAt);

  // A new release shows up on the next sync without any code change.
  model.setAnthropicModels(["claude-opus-6", "claude-opus-5-5"]);
  await service.syncModels();
  let s = await stack.snapshot();
  assert.deepEqual(s.providers[0].models, ["claude-opus-6", "claude-opus-5-5"]);

  // A failed sync keeps the last list.
  model.failNext(500, 5);
  await service.syncModels();
  s = await stack.snapshot();
  assert.deepEqual(s.providers[0].models, ["claude-opus-6", "claude-opus-5-5"]);
  model.failNext(null);

  // Test key refreshes it too.
  model.setAnthropicModels(["claude-opus-6"]);
  const tested = await call("POST", `/api/providers/${provider.id}/test`);
  assert.equal(tested.status, 200);
  assert.equal(tested.body.ok, true);
  assert.equal("models" in tested.body, false);
  s = await stack.snapshot();
  assert.deepEqual(s.providers[0].models, ["claude-opus-6"]);
});

test("prices come from the price list, and unknown costs fill in later", async (t) => {
  const stack = await startStack(t);
  const { github, model, service, store } = stack;
  await signUp(stack);
  const provider = await addAnthropic(stack);
  const ghRepo = github.createRepo({
    owner: "acme",
    name: "prices",
    files: { "src/a.ts": "export const a = 1;\n" },
  });
  const connectionId = await connectGitHub(stack);
  const repo = await addRepo(
    stack,
    connectionId,
    "acme/prices",
    provider.id,
    "claude-sonnet-5-5",
  );

  // Before any pull there are no prices at all: costs are unknown, not zero.
  let s = await stack.snapshot();
  assert.equal(s.prices.at, null);
  assert.deepEqual(s.prices.models, {});
  const pull = await github.openPull({
    repo: ghRepo,
    title: "Change",
    author: "dev",
    head: "change",
    files: { "src/a.ts": "export const a = 2; // BUG(high): wrong value\n" },
  });
  await stack.settle();
  s = await stack.snapshot();
  const first = reviewsFor(s, repo.id, pull.number)[0];
  assert.equal(first.cost, null);

  // A pull fills in the price, and the earlier review gets its cost.
  assert.equal((await service.syncPrices()).ok, true);
  s = await stack.snapshot();
  assert.ok(s.prices.at);
  assert.deepEqual(s.prices.models["claude-sonnet-5-5"], {
    input: 2,
    output: 10,
  });
  // Only models on offer or in use are sent, not the whole list.
  assert.equal("gpt-6-luna" in s.prices.models, false);
  const filled = reviewsFor(s, repo.id, pull.number)[0];
  assert.equal(
    filled.cost,
    (first.inputTokens * 2 + first.outputTokens * 10) / 1_000_000,
  );

  // A failed pull keeps the last prices.
  model.failPrices(1);
  assert.equal((await service.syncPrices()).ok, false);
  s = await stack.snapshot();
  assert.deepEqual(s.prices.models["claude-sonnet-5-5"], {
    input: 2,
    output: 10,
  });

  // A price change is picked up on the next pull.
  model.setPrices({
    "claude-sonnet-5-5": {
      mode: "chat",
      input_cost_per_token: 3e-6,
      output_cost_per_token: 1.5e-5,
    },
  });
  await service.syncPrices();
  s = await stack.snapshot();
  assert.deepEqual(s.prices.models["claude-sonnet-5-5"], {
    input: 3,
    output: 15,
  });
  assert.ok(store.getMeta("prices"));
});

test("price updates can be turned off", async (t) => {
  const stack = await startStack(t, { DIFFBADGER_PRICES_URL: "off" });
  assert.equal(stack.config.pricesUrl, null);
  const out = await stack.service.syncPrices();
  assert.equal(out.ok, false);
  assert.match(out.detail, /off/);
});

test("a newer release shows in the snapshot until it is installed, unless the check is off", async (t) => {
  const stack = await startStack(t);
  const { model, service, store } = stack;
  await signUp(stack);
  const update = async () => (await stack.snapshot()).update;
  assert.equal(await update(), null, "not checked yet");
  await service.checkForUpdate();
  assert.equal(await update(), null, "the latest release is older");

  model.setRelease("v99.1.0");
  await service.checkForUpdate();
  const found = {
    version: "99.1.0",
    url: "https://github.com/kewlguy13x/diffbadger/releases/tag/v99.1.0",
  };
  assert.deepEqual(await update(), found);
  // A failed check keeps the last answer and is only logged.
  model.setRelease(null);
  await service.checkForUpdate();
  assert.deepEqual(await update(), found);
  assert.ok(stack.logs.some((l) => l.startsWith("update check failed")));
  // The stored release is compared again each time, so running it clears it.
  store.setMeta("latest_release", VERSION.split("-")[0]);
  assert.equal(!!(await update()), VERSION.includes("-dev"));

  const off = await startStack(t, { DIFFBADGER_UPDATES_URL: "off" });
  await signUp(off);
  off.store.setMeta("latest_release", "99.1.0");
  await off.service.checkForUpdate();
  assert.equal((await off.snapshot()).update, null);
});

test("context paths must stay inside the repository", async (t) => {
  const stack = await startStack(t);
  await signUp(stack);
  const provider = await addAnthropic(stack);
  stack.github.createRepo({
    owner: "acme",
    name: "widgets",
    files: { "src/app.ts": APP_TS },
  });
  const connectionId = await connectGitHub(stack);
  const repo = await addRepo(
    stack,
    connectionId,
    "acme/widgets",
    provider.id,
    "claude-sonnet-5-5",
  );
  for (const bad of ["../../user", "/etc/passwd", "a/./b", "docs/../../x"]) {
    const r = await stack.call("PATCH", `/api/repos/${repo.id}`, {
      contextPaths: [bad],
    });
    assert.equal(r.status, 400, bad);
  }
  const ok = await stack.call("PATCH", `/api/repos/${repo.id}`, {
    contextPaths: ["docs/AGENTS.md", "..notes.md"],
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test("verified findings survive shifts, dismissal, dependency edits, fixes and regressions", async (t) => {
  const stack = await startStack(t);
  const { github, model, store } = stack;
  await signUp(stack);
  const provider = await addAnthropic(stack);
  const ghRepo = github.createRepo({
    owner: "acme",
    name: "continuity",
    files: {
      "src/lib.ts": "export function helper(){ return 42; }",
      "src/caller.ts": "export const result=calculate(7);",
      "src/calculate.test.ts": "expect(calculate(1)).toBe(42);",
      "src/secrets.ts": "calculate(hiddenValue)",
      "src/ignored.ts": "calculate(ignoredValue)",
    },
  });
  github.setPermission(ghRepo, "dev", "write");
  const repo = await addRepo(
    stack,
    await connectGitHub(stack),
    "acme/continuity",
    provider.id,
    "claude-sonnet-5-5",
  );
  await patchRepo(stack, repo.id, {
    settings: {
      ...repo.settings,
      ignorePaths: ["src/ignored.ts"],
      settleMinutes: 0,
    },
  });
  const path = "src/calculate.ts";
  const bug =
    "import {helper} from './lib';\nexport function calculate(n:number){return 0;} // BUG(high): incorrect value\n";
  const pull = await github.openPull({
    repo: ghRepo,
    title: "Compute",
    head: "calc",
    author: "dev",
    files: { [path]: bug },
  });
  async function latestReview() {
    await stack.settle();
    return latest(reviewsFor(await stack.snapshot(), repo.id, pull.number));
  }
  const first = await latestReview();
  assert.equal(first.usage?.length, 2);
  assert.equal(first.comments[0].state, "new");
  const id = first.comments[0].id!;
  assert.match(model.requests.at(-1)!.system, /Verification pass/);
  const sent = model.requests.at(-1)!.user;
  assert.match(sent, /function helper/);
  assert.match(sent, /calculate\(7\)/);
  assert.match(sent, /toBe\(42\)/);
  assert.doesNotMatch(sent, /hiddenValue|ignoredValue/);
  assert.doesNotMatch(model.requests.at(-1)!.system, /function helper/);
  const command = async (actor: string, action: string) => {
    await github.comment(pull, actor, "@diffbadger " + action);
    await stack.settle();
  };
  const status = () => store.pull(repo.id, pull.number).memory.issues[0].status;
  await command("reader", "dismiss " + id);
  assert.equal(status(), "open");
  await command("dev", "dismiss " + id);
  assert.equal(status(), "dismissed");
  await github.push(pull, { files: { [path]: "// moved\n" + bug } });
  const dismissed = await latestReview();
  assert.equal(dismissed.findings, 0);
  assert.equal(dismissed.progress?.[0].state, "dismissed");
  await command("dev", "reopen " + id);
  await github.push(pull, { files: { "src/caller.ts": "calculate(8);\n" } });
  const related = await latestReview();
  assert.ok(related.changed.includes(path));
  assert.equal(related.comments[0].id, id);
  assert.equal(related.comments[0].line, 3);
  assert.equal(github.reviewCommentsOn(pull).length, 1);
  await github.push(pull, {
    files: { [path]: "export function calculate(){return 42;}\n" },
  });
  assert.equal((await latestReview()).progress?.[0].state, "fixed");
  await github.push(pull, { files: { [path]: bug } });
  const back = await latestReview();
  assert.equal(back.comments[0].state, "reopened");
  assert.equal(back.comments[0].id, id);
  assert.equal(summaries(stack, pull).length, 1);
  assert.match(summaries(stack, pull)[0].body, /reopened/);
  assert.equal(back.comments[0].posted, "summary");
  // A one-line push expands to the entire changed file for a recheck.
  await patchRepo(stack, repo.id, {
    settings: {
      ...repo.settings,
      settleMinutes: 0,
      largePr: { enabled: true, maxLines: 2, action: "skip" },
    },
  });
  const calls = model.requests.length;
  await github.push(pull, { files: { [path]: bug + "// third line\n" } });
  await stack.settle();
  assert.equal(model.requests.length, calls);
  assert.equal(
    latest(eventsFor(await stack.snapshot(), repo.id, pull.number)).outcome,
    "skipped",
  );
  // A missing batch cannot resolve an old finding or hide a force push.
  await patchRepo(stack, repo.id, {
    settings: { ...repo.settings, settleMinutes: 0, fullOnForcePush: false },
  });
  await github.push(pull, {
    files: {
      [path]: "export function calculate(){return 42;}\n",
      "wide.ts": "x".repeat(210000) + "\n",
    },
  });
  const partial = await latestReview();
  assert.equal(partial.coverage?.partial, true);
  assert.equal(partial.progress?.[0].state, "carried");
  assert.equal(status(), "open");
  assert.match(summaries(stack, pull)[0].body, /Partial review/);
  const beforeForce = model.requests.length;
  await github.push(pull, {
    force: true,
    files: { "force.ts": "const x=1;\n" },
  });
  await stack.settle();
  assert.equal(model.requests.length, beforeForce);
  assert.match(
    latest(eventsFor(await stack.snapshot(), repo.id, pull.number)).detail,
    /force push/,
  );
  assert.equal(github.reviewCommentsOn(pull).length, 1);
});

test("shadow reviews, feedback, questions, linked work and approved fallback", async (t) => {
  const stack = await startStack(t);
  const { github, model, store, service } = stack;
  await signUp(stack);
  await service.syncPrices();
  const provider = await addAnthropic(stack);
  const gh = github.createRepo({
    owner: "acme",
    name: "demo",
    files: { "src/a.ts": "old\n" },
  });
  github.setPermission(gh, "dev", "write");
  const repo = await addRepo(
    stack,
    await connectGitHub(stack),
    "acme/demo",
    provider.id,
    "claude-sonnet-5-5",
  );
  const opts = {
    shadow: true,
    reasoningEffort: "medium",
    linkedItems: true,
    diagram: true,
    fallback: { providerId: provider.id, model: "claude-haiku-5-5" },
  };
  await patchRepo(stack, repo.id, { options: opts });
  const invalid = await stack.call("PATCH", "/api/repos/" + repo.id, {
    options: { reasoningEffort: "unknown" },
  });
  assert.equal(invalid.status, 400);
  const partial = await patchRepo(stack, repo.id, {
    options: { diagram: true },
  });
  assert.equal(partial.options?.reasoningEffort, "medium");
  assert.equal(partial.options?.shadow, true);
  assert.deepEqual(partial.options?.fallback, opts.fallback);
  assert.equal(
    (
      await stack.call("POST", "/api/repos/" + repo.id + "/reviews", {
        pr: 1,
        shadow: false,
      })
    ).status,
    409,
  );
  github.addIssue(gh, {
    number: 42,
    title: "Guard the API",
    body: "Require authenticated users",
  });
  model.failNext(429);
  const pull = await github.openPull({
    repo: gh,
    title: "Fixes #42",
    author: "dev",
    head: "change",
    files: {
      "src/a.ts": "import './b';\nvalue // BUG(high): Missing check\n",
      "src/b.ts": "export const b=0;\n",
    },
  });
  await stack.settle();
  const reviews = () =>
    reviewsFor(
      { reviews: store.reviews("") } as Snapshot,
      repo.id,
      pull.number,
    );
  const v = reviews()[0];
  assert.equal(v.shadow, true);
  assert.equal(
    v.usage?.every((u) => u.model === opts.fallback.model),
    true,
  );
  assert.equal(v.model, opts.fallback.model);
  assert.match(v.fallbackReason!, /rate limited/);
  assert.ok(v.cost && v.durationMs);
  assert.deepEqual(v.insights?.imports, [["src/a.ts", "src/b.ts"]]);
  assert.match(model.requests.at(-1)!.user, /Require authenticated users/);
  assert.equal(store.pull(repo.id, pull.number).lastReviewedHead, null);
  const send = (command: string, who = "dev") =>
    github.comment(pull, who, "@diffbadger " + command);
  const count = model.requests.length;
  await send("tests", "reader");
  await send("false-positive Verify existing validation");
  await stack.settle();
  assert.equal(model.requests.length, count);
  assert.equal(
    (await stack.snapshot()).feedback?.[0].note,
    "Verify existing validation",
  );
  assert.equal(github.commentsOn(pull).length, 2);
  assert.equal(github.reviewCommentsOn(pull).length, 0);
  await send("ask Why this Change?");
  await send("review");
  await send("explain");
  await stack.settle();
  assert.equal(reviews().filter((r) => r.question).length, 2);
  assert.ok(model.requests.length >= 4);
  assert.ok(model.requests.every((r) => r.effort === "medium"));
  assert.equal(reviews().filter((r) => !r.question).length, 2);
  assert.ok(model.requests.some((r) => r.user.includes("Why this Change?")));
  assert.ok(
    !model.requests.some((r) =>
      r.system.includes("Verify existing validation"),
    ),
  );
  assert.equal(github.commentsOn(pull).length, 5);
  await patchRepo(stack, repo.id, {
    options: { ...opts, shadow: false, rules: "Verify existing validation" },
  });
  await send("full review");
  await stack.settle();
  assert.equal(github.reviewCommentsOn(pull).length, 1);
  assert.match(summaries(stack, pull)[0].body, /mermaid/);
  assert.match(model.requests.at(-1)!.system, /Verify existing validation/);
  const memory = store.pull(repo.id, pull.number).memory;
  for (const command of [
    "tests",
    "recheck",
    "summarize",
    "suggest",
    "helpful",
    "intentional " + memory.issues[0].id,
  ])
    await send(command);
  await stack.settle();
  assert.equal(reviews().filter((r) => r.question).length, 6);
  assert.deepEqual(store.pull(repo.id, pull.number).memory, memory);
  assert.equal(store.feedback().length, 2);
  assert.equal(store.feedback()[0].verdict, "intentional");
  model.failNext(401);
  await send("full review");
  await stack.settle();
  assert.equal(reviews()[0].status, "failed");
  assert.equal(reviews()[0].fallbackReason, undefined);
  const cleared = await patchRepo(stack, repo.id, {
    options: { fallback: null, reasoningEffort: null },
  });
  assert.equal(cleared.options?.reasoningEffort, null);
  assert.equal(cleared.options?.fallback, null);
  assert.equal(cleared.options?.rules, "Verify existing validation");
});

// Counts of what a pull request check must never write.
function writes(stack: Stack) {
  const db = stack.store.db;
  const count = (table: string) =>
    Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number })
        .n,
    );
  return {
    events: count("events"),
    jobs: count("jobs"),
    reviews: count("reviews"),
    eventRows: JSON.stringify(db.prepare("SELECT * FROM events").all()),
    jobRows: JSON.stringify(db.prepare("SELECT * FROM jobs").all()),
    pulls: JSON.stringify(
      db.prepare("SELECT * FROM pulls ORDER BY repo_id, pr").all(),
    ),
  };
}

// POST /api/pulls/check, asserting that it changed nothing.
async function checkPull(
  stack: Stack,
  body: { url: string } | { repoId: string; pr: number },
  status = 200,
) {
  const before = writes(stack);
  const r = await stack.call<PullCheck & { error?: string }>(
    "POST",
    "/api/pulls/check",
    body,
  );
  assert.equal(r.status, status, JSON.stringify(r.body));
  assert.deepEqual(writes(stack), before, "a check writes nothing");
  return r.body;
}

test("the pull request check: verdicts from the worker's gates, and nothing written", async (t) => {
  const stack = await startStack(t);
  const { call, github, store } = stack;
  await signUp(stack);
  const provider = await addAnthropic(stack);
  const ghRepo = github.createRepo({
    owner: "acme",
    name: "checked",
    files: { "src/app.ts": APP_TS },
  });
  github.setPermission(ghRepo, "dev", "write");
  const connectionId = await connectGitHub(stack);
  const repo = await addRepo(
    stack,
    connectionId,
    "acme/checked",
    provider.id,
    "claude-sonnet-5-5",
  );
  await patchRepo(stack, repo.id, {
    settings: {
      ...repo.settings,
      skipBots: true,
      largePr: { enabled: true, maxLines: 4, action: "skip" },
    },
  });
  const urlOf = (pull: GhPull) =>
    `${github.webUrl}/acme/checked/pull/${pull.number}`;

  const large = await github.openPull({
    repo: ghRepo,
    title: "Big change",
    author: "dev",
    head: "feature/big",
    files: { "src/big.ts": "export const a = 1;\n".repeat(6) },
  });
  const draft = await github.openPull({
    repo: ghRepo,
    title: "Work in progress",
    author: "dev",
    head: "feature/wip",
    draft: true,
    files: { "src/wip.ts": "export const wip = 1;\n" },
  });
  const clean = await github.openPull({
    repo: ghRepo,
    title: "Add subtract",
    author: "dev",
    head: "feature/subtract",
    labels: ["math"],
    files: { "src/sub.ts": "export const sub = (a: number) => a;\n" },
  });
  const bot = await github.openPull({
    repo: ghRepo,
    title: "Bump a dependency",
    author: "ci-bot[bot]",
    authorType: "Bot",
    head: "bump",
    files: { "src/dep.ts": "export const v = 2;\n" },
  });
  await stack.settle();

  for (const skipped of [draft, bot])
    assert.equal(
      github.state.requests.some((r) =>
        r.path.includes(`/pulls/${skipped.number}/files`),
      ),
      false,
    );

  await t.test(
    "over the large pull request limit with action skip",
    async () => {
      const c = await checkPull(stack, { url: urlOf(large) + "/files?w=1" });
      assert.equal(c.repoId, repo.id);
      assert.equal(c.pr, large.number);
      assert.equal(c.verdict.outcome, "skip");
      assert.equal(
        c.verdict.reason,
        `${c.lines} changed lines is over the 4 line limit`,
      );
      assert.equal(c.verdict.tab, "Skipping");
      assert.ok(c.lines! > 4);
      assert.equal(c.scope, "full");
      assert.equal(c.title, "Big change");
      assert.equal(c.author, "dev");
      assert.equal(c.targetBranch, "main");
      assert.equal(c.headSha, large.headSha);
      assert.equal(c.state, "open");
      assert.equal(c.lastReview, null);
      assert.equal(c.job, null);
      // What the worker recorded when the pull request opened.
      assert.equal(c.events[0].outcome, "skipped");
      assert.equal(c.events[0].detail, c.verdict.reason);
    },
  );

  await t.test("a draft while drafts wait", async () => {
    const c = await checkPull(stack, { url: urlOf(draft) });
    assert.equal(c.draft, true);
    assert.deepEqual(c.verdict, {
      outcome: "wait",
      reason: "It's a draft. Reviewed when marked ready",
      tab: "Triggers",
    });
    assert.equal(c.events[0].outcome, "waiting");
  });

  await t.test("a bot author", async () => {
    const c = await checkPull(stack, { url: urlOf(bot) });
    assert.equal(c.authorIsBot, true);
    assert.deepEqual(c.verdict, {
      outcome: "skip",
      reason: "ci-bot[bot] is a bot",
      tab: "Skipping",
    });
  });

  await t.test("an already reviewed head, by number", async () => {
    const c = await checkPull(stack, { repoId: repo.id, pr: clean.number });
    assert.equal(c.verdict.outcome, "reviewed");
    assert.equal(c.verdict.reason, "This commit was already reviewed");
    assert.deepEqual(c.labels, ["math"]);
    assert.ok(c.lastReview, JSON.stringify(c.events));
    assert.equal(c.lastReview.status, "done");
    assert.equal(c.lastReview.headSha, clean.headSha);
    assert.equal(c.lastReview.partial, false);
    assert.equal(c.events[0].outcome, "reviewed");
    assert.equal(c.shadow, false);
  });

  await t.test("new commits waiting to settle", async () => {
    await github.push(clean, {
      files: {
        "src/sub.ts": "export const sub = (a: number, b: number) => a - b;\n",
      },
    });
    await stack.settle();
    const c = await checkPull(stack, { url: urlOf(clean) });
    assert.equal(c.verdict.outcome, "review");
    assert.match(c.verdict.reason, /commits since the last review/);
    assert.equal(c.scope, "incremental");
    assert.equal(c.job?.status, "queued");
    assert.equal(c.job?.kind, "pushed");
  });

  await t.test("paused with @diffbadger pause", async () => {
    await github.comment(clean, "dev", "@diffbadger pause");
    await stack.settle();
    assert.equal(store.pull(repo.id, clean.number).paused, true);
    const c = await checkPull(stack, { url: urlOf(clean) });
    assert.equal(c.verdict.outcome, "paused");
    assert.equal(
      c.verdict.reason,
      "Paused on this pull request with @diffbadger pause",
    );
  });

  await t.test("closed", async () => {
    await github.closePull(draft);
    await stack.settle();
    const c = await checkPull(stack, { url: urlOf(draft) });
    assert.equal(c.state, "closed");
    assert.equal(c.verdict.outcome, "closed");
    assert.equal(c.verdict.reason, "The pull request is closed");
    // The facts still count the pull request's lines.
    assert.equal(c.lines, 1);
  });

  await t.test("notes: no API key, shadow mode, commands off", async () => {
    const before = await checkPull(stack, { url: urlOf(bot) });
    assert.deepEqual(
      before.notes.filter((n) => n.warn),
      [],
      JSON.stringify(before.notes),
    );
    const saved = store.repo(repo.id)!;
    await patchRepo(stack, repo.id, {
      options: { shadow: true },
      settings: { ...saved.settings, commands: false },
    });
    store.db
      .prepare("UPDATE repos SET provider_id = 'gone' WHERE id = ?")
      .run(repo.id);
    const c = await checkPull(stack, { url: urlOf(bot) });
    const text = c.notes.map((n) => n.text).join("\n");
    assert.match(text, /no API key/);
    assert.match(text, /Shadow mode is on/);
    assert.match(text, /Comment commands are off/);
    assert.equal(c.shadow, true);
    // Shadow mode has its own review history.
    const reviewed = await checkPull(stack, { url: urlOf(clean) });
    assert.equal(reviewed.lastReview, null);
    store.db
      .prepare("UPDATE repos SET provider_id = ? WHERE id = ?")
      .run(provider.id, repo.id);
    await patchRepo(stack, repo.id, {
      options: { shadow: false },
      settings: saved.settings,
    });
  });

  await t.test("links and numbers that are not checkable", async () => {
    const notPull = await checkPull(
      stack,
      { url: `${github.webUrl}/acme/checked/issues/1` },
      400,
    );
    assert.match(notPull.error!, /GitHub or Azure DevOps pull request URL/);
    const notAdded = await checkPull(
      stack,
      { url: `${github.webUrl}/acme/other/pull/1` },
      404,
    );
    assert.equal(
      notAdded.error,
      "acme/other isn't added to DiffBadger. Add it under Repositories.",
    );
    const missing = await checkPull(stack, { repoId: repo.id, pr: 999 }, 404);
    assert.match(missing.error!, /no pull request #999 in acme\/checked/);
    await checkPull(stack, { repoId: "nope", pr: 1 }, 404);
    await checkPull(stack, { url: urlOf(clean), pr: 1 } as never, 400);
    // The session and header guards apply.
    assert.equal(
      (
        await call(
          "POST",
          "/api/pulls/check",
          { url: urlOf(clean) },
          { header: false },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          "POST",
          "/api/pulls/check",
          { url: urlOf(clean) },
          { cookie: false },
        )
      ).status,
      401,
    );
  });
});

test("the pull request check on Azure DevOps", async (t) => {
  const stack = await startStack(t);
  const { call, azure } = stack;
  await signUp(stack);
  const openai = await call<Provider>("POST", "/api/providers", {
    kind: "OpenAI",
    key: OPENAI_KEY,
  });
  const connected = await call<{ id: string }>("POST", "/api/azure", {
    orgUrl: azure.orgUrl,
    pat: azure.pat,
  });
  const azRepo = azure.createRepo({
    project: "Platform Team",
    name: "api",
    files: { "src/svc.ts": APP_TS },
  });
  const list = await call<{ repos: AvailableRepo[] }>(
    "GET",
    "/api/available-repos",
  );
  const name = list.body.repos.find(
    (r) => r.connectionId === connected.body.id,
  )?.name;
  assert.ok(name, JSON.stringify(list.body));
  const repo = await addRepo(
    stack,
    connected.body.id,
    name,
    openai.body.id,
    "gpt-6.2-sol",
  );
  const prId = await azure.openPull({
    repo: azRepo.id,
    title: "Add multiply",
    sourceBranch: "feature/multiply",
    files: {
      "src/mul.ts": "export const mul = (a: number, b: number) => a * b;\n",
    },
  });
  await stack.settle();
  // The link as Azure DevOps shows it, with a literal space and other case.
  const url = `${decodeURIComponent(repo.url).toUpperCase()}/pullrequest/${prId}?_a=files`;
  const c = await checkPull(stack, { url });
  assert.equal(c.repoId, repo.id);
  assert.equal(c.pr, prId);
  assert.equal(c.title, "Add multiply");
  assert.equal(c.verdict.outcome, "reviewed");
  assert.ok(c.lastReview);
  assert.equal(c.lastReview.headSha, c.headSha);
  assert.equal(c.lines, 1);
});

for (const delivery of ["webhook", "sweep"])
  test(
    `${delivery} during inference stops verification, preserves usage and only publishes the latest head`,
    { timeout: 20000 },
    async (t) => {
      const stack = await startStack(t);
      const { github, model, store } = stack;
      await signUp(stack);
      const provider = await addAnthropic(stack);
      const project = github.createRepo({
        owner: "acme",
        name: "quick",
        files: {
          "package-lock.json": "old\n",
          "DIFFBADGER.md":
            "Global instruction\n## Paths `src/**`\nCheck both implementations\nCompare with `other.ts`\n## Paths `web/**`\nWeb only",
          "other.ts": "export const counterpart = true;\n",
        },
      });
      const repo = await addRepo(
        stack,
        await connectGitHub(stack),
        "acme/quick",
        provider.id,
        "claude-sonnet-5-5",
      );
      const hold = model.holdResponse();
      const pull = await github.openPull({
        repo: project,
        title: "Small change",
        head: "topic",
        author: "dev",
        files: {
          "src/main.ts": "const a = 1; // BUG(high): old defect\n",
          "package-lock.json": "noise\n".repeat(2000),
        },
      });
      await github.settle();
      await stack.service.tick();
      try {
        await hold.started;
        if (delivery === "sweep") github.failDeliveries(0);
        await github.push(pull, {
          files: {
            "src/main.ts": "const a = 2; // BUG(high): current defect\n",
          },
        });
        await github.settle();
        if (delivery === "sweep") {
          github.failDeliveries(null);
          await stack.service.poll();
        }
      } finally {
        hold.release();
      }
      await stack.settle();
      const rows = store.pullReviews(repo.id, pull.number);
      const obsolete = rows.find((r) => r.status === "superseded")!;
      const done = rows.find((r) => r.status === "done")!;
      assert.equal(rows.length, 2);
      assert.equal(obsolete.metrics?.calls, 1);
      assert.equal(obsolete.usage?.length, 1);
      assert.ok(obsolete.inputTokens > 0);
      assert.equal(done.headSha, pull.headSha);
      assert.equal(done.scope, "full");
      assert.equal(done.coverage?.eligible, 1);
      assert.equal(done.metrics?.calls, 2);
      assert.ok(done.metrics!.hits > 0);
      assert.equal(done.comments[0].posted, "inline");
      assert.equal(github.reviewCommentsOn(pull).length, 1);
      assert.equal(store.pull(repo.id, pull.number).memory.issues.length, 1);
      const last = model.requests.at(-1)!;
      assert.match(last.system, /Check both implementations/);
      assert.doesNotMatch(last.system, /Web only|counterpart = true/);
      assert.match(last.user, /counterpart = true/);
      assert.match(last.user, /PR head/);
      assert.doesNotMatch(last.user, /noise/);
      assert.equal(
        (await stack.service.checkPull(repo.id, pull.number)).lines,
        1,
      );
    },
  );

test("a comparison cannot send an ignored file renamed to a companion path", async (t) => {
  const stack = await startStack(t);
  const { github, model } = stack;
  await signUp(stack);
  const provider = await addAnthropic(stack);
  const project = github.createRepo({
    owner: "acme",
    name: "rename",
    files: {
      "package-lock.json": "ignoredCompanionMarker\n",
      "DIFFBADGER.md": "## Paths `src/**`\nCompare with `other.ts`",
    },
  });
  const repo = await addRepo(
    stack,
    await connectGitHub(stack),
    "acme/rename",
    provider.id,
    "claude-sonnet-5-5",
  );
  assert.ok(repo.settings.ignorePaths.includes("package-lock.json"));
  await patchRepo(stack, repo.id, {
    settings: { ...repo.settings, settleMinutes: 0 },
  });
  const pull = await github.openPull({
    repo: project,
    title: "Move generated code",
    head: "topic",
    author: "dev",
    renames: { "package-lock.json": "other.ts" },
    files: { "src/main.ts": "export const value = 1;\n" },
  });
  await stack.settle();
  const first = model.requests.length;
  assert.ok(first > 0);
  await github.push(pull, {
    files: { "src/main.ts": "export const value = 2;\n" },
  });
  await stack.settle();
  assert.ok(model.requests.length > first);
  for (const request of model.requests)
    assert.doesNotMatch(request.user, /ignoredCompanionMarker/);
});

test("a truncated target tree leaves review coverage partial until a complete retry", async (t) => {
  const stack = await startStack(t);
  const { github, store } = stack;
  await signUp(stack);
  const provider = await addAnthropic(stack);
  const project = github.createRepo({
    owner: "acme",
    name: "tree",
    files: { "src/AGENTS.md": "Review totals" },
  });
  const repo = await addRepo(
    stack,
    await connectGitHub(stack),
    "acme/tree",
    provider.id,
    "claude-sonnet-5-5",
  );
  await patchRepo(stack, repo.id, {
    nestedContext: true,
    settings: { ...repo.settings, settleMinutes: 0 },
  });
  github.truncateTrees(true);
  const pull = await github.openPull({
    repo: project,
    title: "Totals",
    head: "topic",
    author: "dev",
    files: { "src/main.ts": "const total = 1;\n" },
  });
  await stack.settle();
  const first = store.pullReviews(repo.id, pull.number)[0];
  assert.equal(first.coverage?.partial, true);
  assert.match(first.coverage!.gaps.join(" "), /target tree/);
  github.truncateTrees(false);
  await github.push(pull, { files: { "src/main.ts": "const total = 2;\n" } });
  await stack.settle();
  const next = store
    .pullReviews(repo.id, pull.number)
    .find((r) => r.headSha === pull.headSha)!;
  assert.equal(next.scope, "full");
  assert.equal(next.coverage?.partial, false);
});

for (const mode of ["on", "off"]) {
  test(
    "GitHub feedback is attributed, silent and subordinate to explicit commands with webhooks " +
      mode,
    async (t) => {
      const stack = await startStack(t, { DIFFBADGER_WEBHOOKS: mode });
      const { github, store, model, service } = stack;
      await signUp(stack);
      const provider = await addAnthropic(stack);
      const gh = github.createRepo({
        owner: "acme",
        name: "demo",
        files: { "src/a.ts": "old\n" },
      });
      github.setPermission(gh, "dev", "write");
      const repo = await addRepo(
        stack,
        await connectGitHub(stack),
        "acme/demo",
        provider.id,
        "claude-sonnet-5-5",
      );
      await patchRepo(stack, repo.id, {
        settings: { ...repo.settings, settleMinutes: 0 },
      });
      const sync = async () => {
        if (mode === "off") await service.poll();
        await stack.settle();
      };
      const pull = await github.openPull({
        repo: gh,
        title: "Two issues",
        author: "dev",
        head: "work",
        files: {
          "src/a.ts":
            "one // BUG(high): Missing check\ntwo // BUG(high): Missing test\n",
        },
      });
      await sync();
      const [root, other] = github.reviewCommentsOn(pull);
      if (mode === "off") {
        const { publish } = store.pull(repo.id, pull.number);
        delete publish.inlineThreads;
        store.setPull(repo.id, pull.number, { publish });
      }
      const [first, second] = store.pull(repo.id, pull.number).memory.issues;
      assert.ok(root && other && first && second);
      const before = model.requests.length;
      const reply = (body: string, actor = "dev") =>
        github.replyToReview(pull, root, actor, body);
      await reply("Fixed in 0123abc", "stranger");
      await reply("Good catch!", "dev[bot]");
      await reply("Thanks!");
      await github.comment(pull, "dev", "DiffBadger, good catch!");
      await reply("Fixed in " + second.id);
      await reply("@diffbadger pause");
      await github.comment(pull, "dev", "Fixed in 0123abc");
      await github.comment(
        pull,
        "dev",
        "Fixed " + first.id + " and " + second.id,
      );
      await github.replyToReview(
        pull,
        { ...root, id: 999999 },
        "dev",
        "Confirmed.",
      );
      await sync();
      assert.deepEqual(store.feedback(), []);
      assert.equal(store.pull(repo.id, pull.number).paused, false);
      await reply(
        "Confirmed and fixed in 0123abc. Private discussion details.",
      );
      await github.comment(
        pull,
        "dev",
        second.id + ": false positive. Already checked.",
      );
      await sync();
      await sync();
      assert.equal(store.feedback().length, 2);
      const rating = () => store.feedback().find((f) => f.id === first.id)!;
      assert.equal(rating().verdict, "helpful");
      assert.equal(rating().source, "comment");
      assert.equal(rating().note, "");
      assert.equal(
        store.feedback().find((f) => f.id === second.id)?.verdict,
        "false-positive",
      );
      assert.equal(
        github.commentsOn(pull).filter((c) => c.authorType === "Bot").length,
        1,
      );
      await github.comment(pull, "dev", "Fixed " + first.id);
      await sync();
      assert.equal(rating().verdict, "helpful");
      await github.comment(pull, "dev", "@diffbadger intentional " + first.id);
      await sync();
      await reply("Fixed in abc4567");
      await sync();
      assert.equal(rating().source, undefined);
      assert.equal(rating().verdict, "intentional");
      assert.equal(model.requests.length, before);
      if (mode === "off") {
        await github.replyToReview(pull, other, "dev", "This is by design.");
        await github.comment(pull, "dev", "@diffbadger pause");
        await github.closePull(pull);
        await sync();
        assert.equal(
          store.feedback().find((f) => f.id === second.id)?.verdict,
          "intentional",
        );
        assert.equal(store.pull(repo.id, pull.number).paused, false);
      }
    },
  );
}

test("ordinary reply verdicts require a clear stance", () => {
  for (const text of [
    "Correct, and fixed in abc1234.",
    "Fixed in 987abc",
    "Thanks, good catch!",
    "Confirmed.",
  ])
    assert.equal(verdictFor(text), "helpful", text);
  for (const text of [
    "Not a bug.",
    "Can't happen.",
    "False positive",
    "This is a false positive.",
  ])
    assert.equal(verdictFor(text), "false-positive", text);
  for (const text of [
    "Intentional.",
    "Correct, and intended.",
    "Working as intended",
  ])
    assert.equal(verdictFor(text), "intentional", text);
  for (const text of [
    "Looks good",
    "Fixed?",
    "Not fixed",
    "Confirmed, not correct.",
    "Confirmed, this isn't an issue.",
    "Correct, this isn’t a bug.",
    "Confirmed, this wasn't a bug.",
    "Correct, that wasn’t an issue.",
    "Confirmed, that doesn't happen.",
    "Correct, that is not a problem.",
    "Good catch, not yet fixed.",
    "Fixed in a later PR?",
    "Good catch, but wrong here",
    "Maybe intentional",
    "> Fixed",
    "Confirmed false positive",
    "Correct for one case",
    "Not intentional.",
    "This is not a false positive.",
  ])
    assert.equal(verdictFor(text), undefined, text);
});
