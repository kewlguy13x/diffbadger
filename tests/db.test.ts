import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openStore, SCHEMA, type Store } from "../src/server/db.ts";
import { sealer } from "../src/server/secrets.ts";
import { defaultSettings, type Repository } from "../src/shared/types.ts";

function store(t: TestContext): Store {
  const dir = mkdtempSync(join(tmpdir(), "diffbadger-db-"));
  const s = openStore(join(dir, "diffbadger.db"));
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return s;
}

function addRepo(s: Store, over: Partial<Repository> = {}) {
  const connectionId =
    over.connectionId ??
    s.addConnection({
      host: "GitHub",
      name: "diffbadger-test",
      url: "https://example.test/app",
      configSealed: "sealed",
    });
  return s.addRepo({
    host: "GitHub",
    connectionId,
    externalId: "1001",
    name: "acme/widgets",
    url: "https://example.test/acme/widgets",
    enabled: true,
    providerId: "provider-1",
    model: "claude-sonnet-5-5",
    instructionsPath: "DIFFBADGER.md",
    contextPaths: ["AGENTS.md"],
    nestedContext: false,
    defaultBranch: "main",
    settings: defaultSettings(),
    hook: { status: "unknown" },
    extra: { owner: "acme" },
    hookSecretSealed: "hook-sealed",
    ...over,
  });
}

const queuedEvent = (s: Store, repoId: string, pr: number, event: string) =>
  s.addEvent({ repoId, pr, event, outcome: "queued", detail: "Queued" });

// Moves a job's run_after into the past so claimJob sees it as due.
const makeDue = (s: Store, id: string) =>
  s.db
    .prepare("UPDATE jobs SET run_after = ? WHERE id = ?")
    .run(new Date(Date.now() - 1000).toISOString(), id);

// ---------- meta and schema ----------

test("openStore creates the schema once and reopens the same file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diffbadger-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "diffbadger.db");
  const first = openStore(file);
  first.setMeta("owner", "first");
  first.setMeta("owner", "second");
  first.close();
  const again = openStore(file);
  assert.equal(again.getMeta("owner"), "second");
  assert.equal(again.getMeta("absent"), null);
  assert.equal(
    (again.db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version,
    SCHEMA.length,
  );
  again.close();
});

test("a version 1 database migrates to the same schema as a new one and keeps its data", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diffbadger-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new DatabaseSync(join(dir, "old.db"));
  old.exec(SCHEMA[0]);
  old.exec("PRAGMA user_version = 1");
  old.prepare("INSERT INTO meta (key, value) VALUES ('owner', 'kept')").run();
  old.prepare("INSERT INTO pulls (repo_id, pr) VALUES ('r', 1)").run();
  old.close();

  const migrated = openStore(join(dir, "old.db"));
  const fresh = openStore(join(dir, "fresh.db"));
  t.after(() => {
    migrated.close();
    fresh.close();
  });
  const shape = (s: Store) =>
    (
      s.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name",
        )
        .all() as { name: string }[]
    ).map(({ name }) => ({
      name,
      columns: s.db.prepare(`PRAGMA table_info(${name})`).all(),
    }));
  assert.deepEqual(shape(migrated), shape(fresh));
  assert.equal(migrated.getMeta("owner"), "kept");
  assert.equal(migrated.pull("r", 1).lastSeenHead, null);
  assert.deepEqual(migrated.pull("r", 1).publish, { inlineKeys: [] });
});

// ---------- repositories ----------

test("a repository can be added only once per connection", (t) => {
  const s = store(t);
  const id = addRepo(s);
  const connectionId = s.repo(id)!.connectionId;
  assert.throws(() => addRepo(s, { connectionId }));
  addRepo(s, { connectionId, externalId: "1002", name: "acme/gadgets" });
  assert.equal(s.repos().length, 2);
});

test("stored settings missing newer fields are filled with defaults", (t) => {
  const s = store(t);
  const id = addRepo(s);
  s.db
    .prepare("UPDATE repos SET settings_json = ? WHERE id = ?")
    .run(JSON.stringify({ maxComments: 9 }), id);
  const settings = s.repo(id)!.settings;
  assert.equal(settings.maxComments, 9);
  assert.equal(settings.minSeverity, defaultSettings().minSeverity);
  assert.deepEqual(settings.ignorePaths, defaultSettings().ignorePaths);
});

test("removing a repository cancels its queued jobs and forgets pull state", (t) => {
  const s = store(t);
  const id = addRepo(s);
  const other = addRepo(s, {
    externalId: "2002",
    connectionId: s.repo(id)!.connectionId,
  });
  const job = s.enqueue(id, 1, "opened", 0, null);
  const kept = s.enqueue(other, 1, "opened", 0, null);
  s.setPull(id, 1, { lastSeenHead: "abc", paused: true });
  s.removeRepo(id);
  assert.equal(s.job(job)!.status, "cancelled");
  assert.equal(s.job(kept)!.status, "queued");
  assert.deepEqual(s.pull(id, 1), {
    memory: { issues: [], dependencies: [], incomplete: false },
    lastSeenHead: null,
    lastReviewedHead: null,
    publish: { inlineKeys: [] },
    paused: false,
    seen: null,
  });
});

// ---------- job queue ----------

test("enqueue keeps one queued job per pull request and ranks its kind", (t) => {
  const s = store(t);
  const first = s.enqueue("r", 1, "pushed", 0, null);
  // Each later kind outranks the one before.
  for (const kind of ["opened", "command", "full", "manual"] as const) {
    assert.equal(s.enqueue("r", 1, kind, 0, null), first);
    assert.equal(s.job(first)!.kind, kind);
  }
  // Lower-ranked triggers never downgrade it.
  for (const kind of ["full", "command", "opened", "pushed"] as const) {
    assert.equal(s.enqueue("r", 1, kind, 0, null), first);
    assert.equal(s.job(first)!.kind, "manual");
  }
  // Other pull requests and repositories get their own job.
  assert.notEqual(s.enqueue("r", 2, "pushed", 0, null), first);
  assert.notEqual(s.enqueue("other", 1, "pushed", 0, null), first);
  const count = s.db
    .prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'")
    .get() as { n: number };
  assert.equal(count.n, 3);
});

test("enqueue folds the older queued event into the newer one", (t) => {
  const s = store(t);
  const e1 = queuedEvent(s, "r", 1, "Pushed abc");
  const e2 = queuedEvent(s, "r", 1, "Pushed def");
  const job = s.enqueue("r", 1, "pushed", 0, e1);
  s.enqueue("r", 1, "pushed", 0, e2);
  assert.equal(s.job(job)!.eventId, e2);
  const events = Object.fromEntries(
    s.events("1970-01-01T00:00:00.000Z").map((e) => [e.id, e]),
  );
  assert.equal(events[e1].outcome, "skipped");
  assert.equal(events[e1].detail, "Folded into a later review");
  assert.equal(events[e2].outcome, "queued");

  // A trigger without an event keeps the current one and folds nothing.
  s.enqueue("r", 1, "pushed", 0, null);
  assert.equal(s.job(job)!.eventId, e2);
  assert.equal(
    s.events("1970-01-01T00:00:00.000Z").find((e) => e.id === e2)!.outcome,
    "queued",
  );
});

test("enqueue only folds events that are still queued", (t) => {
  const s = store(t);
  const e1 = s.addEvent({
    repoId: "r",
    pr: 1,
    event: "Pushed",
    outcome: "waiting",
    detail: "Waiting",
  });
  const e2 = queuedEvent(s, "r", 1, "Pushed again");
  s.enqueue("r", 1, "pushed", 0, e1);
  s.enqueue("r", 1, "pushed", 0, e2);
  const e = s.events("1970-01-01T00:00:00.000Z").find((x) => x.id === e1)!;
  assert.deepEqual([e.outcome, e.detail], ["waiting", "Waiting"]);
});

test("claimJob waits for run_after and moves a coalesced job later", async (t) => {
  const s = store(t);
  const id = s.enqueue("r", 1, "pushed", 60_000, null);
  assert.equal(s.claimJob(), null);
  makeDue(s, id);
  // A new push restarts the settle time.
  s.enqueue("r", 1, "pushed", 60_000, null);
  assert.equal(s.claimJob(), null);

  const soon = s.enqueue("r", 2, "opened", 20, null);
  assert.equal(s.claimJob(), null);
  await new Promise((r) => setTimeout(r, 40));
  const claimed = s.claimJob()!;
  assert.equal(claimed.id, soon);
  assert.equal(claimed.status, "running");
  assert.equal(claimed.attempts, 1);
});

test("claimJob takes the earliest due job first", (t) => {
  const s = store(t);
  const later = s.enqueue("r", 1, "opened", 0, null);
  const earlier = s.enqueue("r", 2, "opened", 0, null);
  s.db
    .prepare("UPDATE jobs SET run_after = ? WHERE id = ?")
    .run("2000-01-01T00:00:00.000Z", earlier);
  assert.equal(s.claimJob()!.id, earlier);
  assert.equal(s.claimJob()!.id, later);
  assert.equal(s.claimJob(), null);
});

test("claimJob never runs two jobs for the same pull request at once", (t) => {
  const s = store(t);
  const first = s.enqueue("r", 1, "opened", 0, null);
  assert.equal(s.claimJob()!.id, first);
  // While the first runs, a new trigger queues a second job instead of coalescing.
  const second = s.enqueue("r", 1, "pushed", 0, null);
  assert.notEqual(second, first);
  const elsewhere = s.enqueue("r", 2, "opened", 0, null);
  assert.equal(s.claimJob()!.id, elsewhere);
  assert.equal(s.claimJob(), null);
  assert.equal(s.hasQueued("r", 1), true);

  s.finishJob(first, "done", "review-1", null);
  const next = s.claimJob()!;
  assert.equal(next.id, second);
  assert.equal(next.kind, "pushed");
});

test("retryJob requeues with a delay and keeps the attempt count", (t) => {
  const s = store(t);
  const id = s.enqueue("r", 1, "opened", 0, null);
  s.claimJob();
  s.retryJob(id, 60_000, "The provider is rate limiting requests");
  const waiting = s.job(id)!;
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.error, "The provider is rate limiting requests");
  assert.ok(Date.parse(waiting.runAfter) > Date.now() + 50_000);
  assert.equal(s.claimJob(), null);

  makeDue(s, id);
  const again = s.claimJob()!;
  assert.equal(again.id, id);
  assert.equal(again.attempts, 2);
});

test("cancelJobs cancels only queued jobs of that pull request and says why", (t) => {
  const s = store(t);
  const running = s.enqueue("r", 1, "opened", 0, null);
  s.claimJob();
  const event = { repoId: "r", pr: 1, event: "Pushed", detail: "Waiting" };
  const eventId = s.queue(event, "pushed", 60_000);
  const queued = s.job(
    (
      s.db.prepare("SELECT id FROM jobs WHERE event_id = ?").get(eventId) as {
        id: string;
      }
    ).id,
  )!;
  const otherEvent = s.queue({ ...event, pr: 2 }, "opened");
  s.cancelJobs("r", 1);
  assert.equal(s.job(running)!.status, "running");
  assert.equal(s.job(queued.id)!.status, "cancelled");
  const events = Object.fromEntries(
    s.events("1970-01-01T00:00:00.000Z").map((e) => [e.id, e]),
  );
  assert.deepEqual(
    [events[eventId].outcome, events[eventId].detail],
    ["skipped", "Pull request closed"],
  );
  assert.equal(events[otherEvent].outcome, "queued");
  assert.equal(s.dueJobs(), 1, "the other pull request's job is still due");
});

test("a delivery ID is handled once and forgotten after a week", (t) => {
  const s = store(t);
  assert.equal(s.firstDelivery("d1"), true);
  assert.equal(s.firstDelivery("d1"), false);
  assert.equal(s.firstDelivery("d2"), true);
  s.db
    .prepare("UPDATE deliveries SET at = ? WHERE id = 'd1'")
    .run(new Date(Date.now() - 8 * 86_400_000).toISOString());
  assert.equal(s.firstDelivery("d1"), true);
  // A delivery that failed is forgotten, so its redelivery is handled.
  s.forgetDelivery("d2");
  assert.equal(s.firstDelivery("d2"), true);
});

test("requeueRunning puts interrupted jobs back in the queue", (t) => {
  const s = store(t);
  const a = s.enqueue("r", 1, "opened", 0, null);
  const b = s.enqueue("r", 2, "opened", 0, null);
  s.claimJob();
  s.claimJob();
  s.finishJob(b, "done", null, null);
  s.requeueRunning();
  assert.equal(s.job(a)!.status, "queued");
  assert.equal(s.job(b)!.status, "done");
  const again = s.claimJob()!;
  assert.equal(again.id, a);
  assert.equal(again.attempts, 2);
});

// ---------- sessions ----------

test("sessions are valid until they expire or are deleted", (t) => {
  const s = store(t);
  s.createSession("live", 7);
  s.createSession("other", 7);
  s.createSession("stale", -1);
  assert.equal(s.sessionValid("live"), true);
  assert.equal(s.sessionValid("stale"), false);
  assert.equal(s.sessionValid("never-created"), false);
  // Creating a session clears expired ones.
  s.createSession("third", 1);
  const rows = s.db.prepare("SELECT id FROM sessions").all() as {
    id: string;
  }[];
  assert.equal(rows.length, 3);
  // Stored hashed: the cookie value itself is not in the database.
  for (const r of rows)
    assert.ok(!["live", "other", "third"].includes(r.id), r.id);

  s.deleteSession("live");
  assert.equal(s.sessionValid("live"), false);
  assert.equal(s.sessionValid("other"), true);
  s.deleteAllSessions();
  assert.equal(s.sessionValid("other"), false);
  assert.equal(s.sessionValid("third"), false);
});

// ---------- providers ----------

test("providers keep their key sealed and expose only the tail", (t) => {
  const s = store(t);
  const seal = sealer(randomBytes(32));
  const key = "sk-test-anthropic-0001";
  const id = s.addProvider({
    kind: "Anthropic",
    label: "Team key",
    keySealed: seal.seal(key),
    keyTail: key.slice(-4),
  });

  const listed = s.providers();
  assert.equal(listed.length, 1);
  assert.deepEqual(
    { ...listed[0], addedAt: "" },
    {
      id,
      kind: "Anthropic",
      label: "Team key",
      keyTail: "0001",
      baseUrl: undefined,
      addedAt: "",
      check: undefined,
    },
  );
  assert.ok(!JSON.stringify(listed).includes(key));

  const stored = s.provider(id)!;
  assert.notEqual(stored.keySealed, key);
  assert.ok(!stored.keySealed.includes(key));
  assert.equal(seal.open(stored.keySealed), key);
  const raw = s.db.prepare("SELECT * FROM providers").all();
  assert.ok(!JSON.stringify(raw).includes(key));
  // Another key cannot open it.
  assert.throws(() => sealer(randomBytes(32)).open(stored.keySealed));
});

test("a retried or requeued job absorbs the job queued behind it", (t) => {
  const s = store(t);
  const repoId = addRepo(s);
  const first = s.enqueue(repoId, 7, "pushed", 0, null);
  makeDue(s, first);
  assert.equal(s.claimJob()?.id, first);
  // A new trigger while the first one runs queues a second job.
  const laterEvent = queuedEvent(s, repoId, 7, "Labeled");
  const second = s.enqueue(repoId, 7, "full", 0, laterEvent);
  assert.notEqual(second, first);
  s.retryJob(first, 0, "503");
  const queued = s.db
    .prepare("SELECT id, kind FROM jobs WHERE status = 'queued'")
    .all() as { id: string; kind: string }[];
  assert.deepEqual(
    queued.map((r) => ({ ...r })),
    [{ id: first, kind: "full" }],
    "one queued job, upgraded to the higher rank",
  );
  assert.equal(s.job(second)?.status, "cancelled");

  makeDue(s, first);
  assert.equal(s.claimJob()?.id, first);
  const third = s.enqueue(repoId, 7, "pushed", 0, null);
  s.requeueRunning();
  const after = s.db
    .prepare("SELECT id FROM jobs WHERE status = 'queued'")
    .all() as { id: string }[];
  assert.deepEqual(
    after.map((r) => r.id),
    [first],
  );
  assert.equal(s.job(third)?.status, "cancelled");
});

test("removing a repository drops its polling notes", (t) => {
  const s = store(t);
  s.setMeta("poll:r1", "{}");
  s.setMeta("refused:r1:3:mallory", "x");
  s.setMeta("baseline-pending:r1", "x");
  s.setMeta("poll:r2", "{}");
  s.removeRepo("r1");
  assert.equal(s.getMeta("poll:r1"), null);
  assert.equal(s.getMeta("baseline-pending:r1"), null);
  assert.equal(s.getMeta("refused:r1:3:mallory"), null);
  assert.equal(s.getMeta("poll:r2"), "{}");
  assert.deepEqual(
    s.metaWithPrefix("poll:").map((m) => m.key),
    ["poll:r2"],
  );
  s.deleteMeta("poll:r2");
  assert.equal(s.getMeta("poll:r2"), null);
});

test("newest comment wins until an explicit rating replaces it", (t) => {
  const s = store(t);
  const comment = {
    repoId: "r",
    pr: 1,
    id: "issue",
    shadow: false,
    source: "comment",
    actor: "dev",
    note: "",
    title: "Issue",
    path: "file.ts",
    at: "2026-01-02T00:00:00.000Z",
    verdict: "helpful",
  } as const;
  s.recordFeedback(comment);
  s.recordFeedback({
    ...comment,
    verdict: "intentional",
    at: "2026-01-01T00:00:00.000Z",
  });
  assert.deepEqual(s.feedback(), [comment]);
  s.recordFeedback({
    ...comment,
    source: undefined,
    verdict: "false-positive",
  });
  s.recordFeedback({ ...comment, at: "2026-01-03T00:00:00.000Z" });
  assert.equal(s.feedback().length, 1);
  assert.equal(s.feedback()[0].verdict, "false-positive");
});
