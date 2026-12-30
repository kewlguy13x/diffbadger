// SQLite storage. One file in the data folder holds settings, sealed secrets,
// review history and the job queue. Structured fields are JSON columns.
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type {
  Connection,
  Hook,
  Provider,
  ProviderKind,
  Repository,
  Review,
  Settings,
  TriggerEvent,
  Feedback,
  Host,
} from "../shared/types.ts";
import { defaultSettings } from "../shared/types.ts";
import type { Memory } from "./continuity.ts";
import type { PublishState } from "./hosts/types.ts";

// Each entry migrates the database one version up; exported for the
// migration test. Never edit an entry once released, add one.
export const SCHEMA = [
  // Version 1
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    key_sealed TEXT NOT NULL,
    key_tail TEXT NOT NULL,
    base_url TEXT,
    check_json TEXT,
    added_at TEXT NOT NULL
  );
  CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    config_sealed TEXT NOT NULL,
    added_at TEXT NOT NULL
  );
  CREATE TABLE repos (
    id TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    connection_id TEXT NOT NULL REFERENCES connections(id),
    external_id TEXT NOT NULL,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    extra_json TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    instructions_path TEXT NOT NULL,
    context_paths_json TEXT NOT NULL,
    nested_context INTEGER NOT NULL,
    default_branch TEXT NOT NULL,
    settings_json TEXT NOT NULL,
    hook_json TEXT NOT NULL,
    hook_secret_sealed TEXT NOT NULL,
    added_at TEXT NOT NULL,
    UNIQUE (connection_id, external_id)
  );
  CREATE TABLE pulls (
    repo_id TEXT NOT NULL,
    pr INTEGER NOT NULL,
    last_seen_head TEXT,
    last_reviewed_head TEXT,
    publish_json TEXT NOT NULL DEFAULT '{"inlineKeys":[]}',
    paused INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repo_id, pr)
  );
  CREATE TABLE reviews (
    id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL,
    pr INTEGER NOT NULL,
    at TEXT NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX reviews_at ON reviews (at DESC);
  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL,
    pr INTEGER NOT NULL,
    at TEXT NOT NULL,
    event TEXT NOT NULL,
    outcome TEXT NOT NULL,
    detail TEXT NOT NULL
  );
  CREATE INDEX events_at ON events (at DESC);
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL,
    pr INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    run_after TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    event_id TEXT,
    review_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX jobs_due ON jobs (status, run_after);
  `,
  // Version 2: what polling last saw of a pull request besides its head, so a
  // draft marked ready or a new label is noticed without webhooks.
  `ALTER TABLE pulls ADD COLUMN seen_json TEXT;`,
  // Version 3: sessions are stored hashed; sign everyone in again.
  `DELETE FROM sessions;`,
  // Version 4: the models each key can use, synced from the provider.
  `ALTER TABLE providers ADD COLUMN models_json TEXT;`,
  // Version 5: per-PR finding identities and evidence references, never raw patches.
  `ALTER TABLE pulls ADD COLUMN memory_json TEXT;`,
  // Version 6: repository options, questions, shadow reviews and feedback.
  `ALTER TABLE repos ADD COLUMN options_json TEXT;
  ALTER TABLE jobs ADD COLUMN question TEXT;
  ALTER TABLE jobs ADD COLUMN shadow INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE pulls ADD COLUMN shadow_head TEXT;
  ALTER TABLE pulls ADD COLUMN shadow_memory TEXT;
  CREATE TABLE feedback (repo_id TEXT, pr INTEGER, issue TEXT, shadow INTEGER, json TEXT,
    PRIMARY KEY(repo_id,pr,issue,shadow));`,
  // Version 7: GitHub delivery IDs already handled, so a redelivery is not
  // acted on twice.
  `CREATE TABLE deliveries (id TEXT PRIMARY KEY, at TEXT NOT NULL);`,
  // Version 8: how an Azure DevOps connection signs in, and when a service
  // principal's client secret expires (entered by the admin; Microsoft does
  // not say). Kept outside the sealed config so the portal can list them.
  `ALTER TABLE connections ADD COLUMN credential TEXT;
  ALTER TABLE connections ADD COLUMN secret_expires_on TEXT;`,
];

// How long a handled delivery ID is remembered.
const DELIVERY_MEMORY_MS = 7 * 86_400_000;

// What a review job does. opened and pushed follow the repository's trigger
// and skip settings; the others were asked for and ignore them.
export type JobKind =
  | "opened" // first review of a pull request
  | "pushed" // new commits on a reviewed pull request
  | "manual" // Review now in the portal
  | "question" // @diffbadger ask, explain and the other answers
  | "command" // @diffbadger review
  | "full"; // @diffbadger full review

// Requests beat automatic triggers; a full review beats an incremental one.
const RANK: Record<JobKind, number> = {
  question: 0,
  pushed: 0,
  opened: 1,
  command: 2,
  full: 3,
  manual: 4,
};

export type Job = {
  id: string;
  repoId: string;
  pr: number;
  shadow: boolean;
  question?: string;
  kind: JobKind;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  runAfter: string;
  attempts: number;
  eventId: string | null;
  reviewId: string | null;
  error: string | null;
};

export type PullState = {
  memory: Memory;
  lastSeenHead: string | null;
  lastReviewedHead: string | null;
  publish: PublishState;
  paused: boolean;
  seen: { draft: boolean; labels: string[] } | null;
};

type Row = Record<string, string | number | null>;
const now = () => new Date().toISOString();
const json = <T>(text: unknown, fallback: T): T => {
  try {
    return text == null ? fallback : (JSON.parse(String(text)) as T);
  } catch {
    return fallback;
  }
};

export type Store = ReturnType<typeof openStore>;

const sessionKey = (id: string) =>
  createHash("sha256").update(id).digest("base64url");

export function openStore(file: string) {
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  const version = Number(
    (db.prepare("PRAGMA user_version").get() as Row).user_version,
  );
  for (let v = version; v < SCHEMA.length; v++) {
    db.exec("BEGIN");
    db.exec(SCHEMA[v]);
    db.exec(`PRAGMA user_version = ${v + 1}`);
    db.exec("COMMIT");
  }

  const all = (sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).all(...args) as Row[];
  const one = (sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).get(...args) as Row | undefined;
  const run = (sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).run(...args);

  const toProvider = (r: Row): Provider => ({
    id: String(r.id),
    kind: r.kind as ProviderKind,
    label: String(r.label),
    keyTail: String(r.key_tail),
    baseUrl: r.base_url ? String(r.base_url) : undefined,
    addedAt: String(r.added_at),
    check: json(r.check_json, undefined),
    ...json<{ models?: string[]; modelsAt?: string }>(r.models_json, {}),
  });

  const toConnection = (r: Row): Connection => ({
    id: String(r.id),
    host: r.host as Host,
    name: String(r.name),
    url: String(r.url),
    addedAt: String(r.added_at),
    ...(r.credential
      ? { credential: r.credential as Connection["credential"] }
      : {}),
    ...(r.secret_expires_on
      ? { secretExpiresOn: String(r.secret_expires_on) }
      : {}),
  });

  const toRepo = (r: Row): Repository & { extra: Record<string, string> } => ({
    id: String(r.id),
    host: r.host as Host,
    connectionId: String(r.connection_id),
    externalId: String(r.external_id),
    name: String(r.name),
    url: String(r.url),
    enabled: !!r.enabled,
    providerId: String(r.provider_id),
    model: String(r.model),
    options: json(r.options_json, {}),
    instructionsPath: String(r.instructions_path),
    contextPaths: json(r.context_paths_json, []),
    nestedContext: !!r.nested_context,
    defaultBranch: String(r.default_branch),
    // Fill settings added after this row was saved with their defaults.
    settings: {
      ...defaultSettings(),
      ...json<Partial<Settings>>(r.settings_json, {}),
    },
    hook: json<Hook>(r.hook_json, { status: "unknown" }),
    addedAt: String(r.added_at),
    extra: json(r.extra_json, {}),
  });

  const toJob = (r: Row): Job => ({
    id: String(r.id),
    repoId: String(r.repo_id),
    pr: Number(r.pr),
    shadow: !!r.shadow,
    question: r.question ? String(r.question) : undefined,
    kind: r.kind as JobKind,
    status: r.status as Job["status"],
    runAfter: String(r.run_after),
    attempts: Number(r.attempts),
    eventId: r.event_id ? String(r.event_id) : null,
    reviewId: r.review_id ? String(r.review_id) : null,
    error: r.error ? String(r.error) : null,
  });

  const toEvent = (r: Row): TriggerEvent => ({
    id: String(r.id),
    repoId: String(r.repo_id),
    pr: Number(r.pr),
    at: String(r.at),
    event: String(r.event),
    outcome: r.outcome as TriggerEvent["outcome"],
    detail: String(r.detail),
  });

  function transaction<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  const deleteMetaWithPrefix = (prefix: string) =>
    run("DELETE FROM meta WHERE substr(key, 1, length(?)) = ?", prefix, prefix);

  // A job that goes back to the queue (a retry, or a restart) takes over any
  // other job queued for the same pull request, so it still runs only once.
  function absorbQueued(id: string) {
    const job = toJob(one("SELECT * FROM jobs WHERE id = ?", id)!);
    if (job.kind === "question") return;
    for (const r of all(
      "SELECT * FROM jobs WHERE repo_id = ? AND pr = ? AND kind != 'question' AND status = 'queued' AND id != ? AND shadow = ?",
      job.repoId,
      job.pr,
      id,
      Number(job.shadow),
    )) {
      const other = toJob(r);
      if (RANK[other.kind] > RANK[job.kind]) {
        run("UPDATE jobs SET kind = ? WHERE id = ?", other.kind, id);
        job.kind = other.kind;
      }
      run(
        "UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ?",
        now(),
        other.id,
      );
      if (other.eventId && other.eventId !== job.eventId)
        run(
          "UPDATE events SET outcome = 'skipped', detail = 'Folded into a later review' WHERE id = ? AND outcome = 'queued'",
          other.eventId,
        );
    }
  }

  return {
    db,
    close: () => db.close(),

    // ---------- meta and sessions ----------
    getMeta: (key: string) => {
      const r = one("SELECT value FROM meta WHERE key = ?", key);
      return r ? String(r.value) : null;
    },
    setMeta: (key: string, value: string) =>
      run(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        key,
        value,
      ),
    deleteMeta: (key: string) => run("DELETE FROM meta WHERE key = ?", key),
    // Keys and values starting with prefix, for cleanup of per-item entries.
    metaWithPrefix: (prefix: string) =>
      all(
        "SELECT key, value FROM meta WHERE substr(key, 1, length(?)) = ?",
        prefix,
        prefix,
      ).map((r) => ({ key: String(r.key), value: String(r.value) })),
    deleteMetaWithPrefix,

    // Sessions are stored as a hash of the cookie value, so a copy of the
    // database does not hold usable sessions.
    createSession(id: string, days: number) {
      run("DELETE FROM sessions WHERE expires_at < ?", now());
      run(
        "INSERT INTO sessions (id, created_at, expires_at) VALUES (?, ?, ?)",
        sessionKey(id),
        now(),
        new Date(Date.now() + days * 86_400_000).toISOString(),
      );
    },
    sessionValid: (id: string) =>
      !!one(
        "SELECT 1 FROM sessions WHERE id = ? AND expires_at > ?",
        sessionKey(id),
        now(),
      ),
    deleteSession: (id: string) =>
      run("DELETE FROM sessions WHERE id = ?", sessionKey(id)),
    deleteAllSessions: () => run("DELETE FROM sessions"),

    // ---------- providers ----------
    providers: () =>
      all("SELECT * FROM providers ORDER BY added_at").map(toProvider),
    provider: (id: string) => {
      const r = one("SELECT * FROM providers WHERE id = ?", id);
      return r ? { ...toProvider(r), keySealed: String(r.key_sealed) } : null;
    },
    addProvider(p: Omit<Provider, "id" | "addedAt"> & { keySealed: string }) {
      const id = randomUUID();
      run(
        "INSERT INTO providers (id, kind, label, key_sealed, key_tail, base_url, check_json, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        p.kind,
        p.label,
        p.keySealed,
        p.keyTail,
        p.baseUrl ?? null,
        p.check ? JSON.stringify(p.check) : null,
        now(),
      );
      return id;
    },
    replaceProviderKey: (id: string, keySealed: string, keyTail: string) =>
      run(
        "UPDATE providers SET key_sealed = ?, key_tail = ? WHERE id = ?",
        keySealed,
        keyTail,
        id,
      ),
    setProviderModels: (id: string, models: string[]) =>
      run(
        "UPDATE providers SET models_json = ? WHERE id = ?",
        JSON.stringify({ models, modelsAt: now() }),
        id,
      ),
    setProviderCheck: (id: string, check: Provider["check"]) =>
      run(
        "UPDATE providers SET check_json = ? WHERE id = ?",
        JSON.stringify(check),
        id,
      ),
    removeProvider: (id: string) =>
      run("DELETE FROM providers WHERE id = ?", id),

    // ---------- connections ----------
    connections: () =>
      all("SELECT * FROM connections ORDER BY added_at").map(toConnection),
    connection: (id: string) => {
      const r = one("SELECT * FROM connections WHERE id = ?", id);
      return r
        ? { ...toConnection(r), configSealed: String(r.config_sealed) }
        : null;
    },
    // A GitHub App connection gets its ID before the app exists, since the
    // app's webhook URL carries it.
    addConnection(
      c: Omit<Connection, "id" | "addedAt"> & {
        configSealed: string;
        id?: string;
      },
    ) {
      const id = c.id ?? randomUUID();
      run(
        "INSERT INTO connections (id, host, name, url, config_sealed, added_at, credential, secret_expires_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        c.host,
        c.name,
        c.url,
        c.configSealed,
        now(),
        c.credential ?? null,
        c.secretExpiresOn ?? null,
      );
      return id;
    },
    // New credentials for an existing connection; its repositories, hooks
    // and comment markers stay as they are.
    replaceConnectionCredential: (
      id: string,
      c: Pick<Connection, "credential" | "secretExpiresOn"> & {
        configSealed: string;
      },
    ) =>
      run(
        "UPDATE connections SET config_sealed = ?, credential = ?, secret_expires_on = ? WHERE id = ?",
        c.configSealed,
        c.credential ?? null,
        c.secretExpiresOn ?? null,
        id,
      ),
    removeConnection: (id: string) =>
      run("DELETE FROM connections WHERE id = ?", id),

    // ---------- repositories ----------
    repos: () => all("SELECT * FROM repos ORDER BY added_at").map(toRepo),
    repo: (id: string) => {
      const r = one("SELECT * FROM repos WHERE id = ?", id);
      return r ? toRepo(r) : null;
    },
    repoByExternal: (connectionId: string, externalId: string) => {
      const r = one(
        "SELECT * FROM repos WHERE connection_id = ? AND external_id = ?",
        connectionId,
        externalId,
      );
      return r ? toRepo(r) : null;
    },
    repoHookSecret: (id: string) =>
      String(
        one("SELECT hook_secret_sealed FROM repos WHERE id = ?", id)
          ?.hook_secret_sealed ?? "",
      ),
    addRepo(
      r: Omit<Repository, "id" | "addedAt"> & {
        extra: Record<string, string>;
        hookSecretSealed: string;
      },
    ) {
      const id = randomUUID();
      run(
        `INSERT INTO repos (id, host, connection_id, external_id, name, url, extra_json, enabled,
          provider_id, model, instructions_path, context_paths_json, nested_context, default_branch,
          settings_json, hook_json, hook_secret_sealed, added_at,options_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        r.host,
        r.connectionId,
        r.externalId,
        r.name,
        r.url,
        JSON.stringify(r.extra),
        r.enabled ? 1 : 0,
        r.providerId,
        r.model,
        r.instructionsPath,
        JSON.stringify(r.contextPaths),
        r.nestedContext ? 1 : 0,
        r.defaultBranch,
        JSON.stringify(r.settings),
        JSON.stringify(r.hook),
        r.hookSecretSealed,
        now(),
        JSON.stringify(r.options ?? {}),
      );
      return id;
    },
    updateRepo(
      id: string,
      c: Partial<
        Pick<
          Repository,
          | "options"
          | "enabled"
          | "providerId"
          | "model"
          | "instructionsPath"
          | "contextPaths"
          | "nestedContext"
          | "settings"
          | "name"
          | "defaultBranch"
          | "hook"
        >
      >,
    ) {
      const cols: [string, string | number][] = [];
      if (c.options) cols.push(["options_json", JSON.stringify(c.options)]);
      if (c.enabled !== undefined) cols.push(["enabled", c.enabled ? 1 : 0]);
      if (c.providerId !== undefined) cols.push(["provider_id", c.providerId]);
      if (c.model !== undefined) cols.push(["model", c.model]);
      if (c.instructionsPath !== undefined)
        cols.push(["instructions_path", c.instructionsPath]);
      if (c.contextPaths !== undefined)
        cols.push(["context_paths_json", JSON.stringify(c.contextPaths)]);
      if (c.nestedContext !== undefined)
        cols.push(["nested_context", c.nestedContext ? 1 : 0]);
      if (c.settings !== undefined)
        cols.push(["settings_json", JSON.stringify(c.settings)]);
      if (c.name !== undefined) cols.push(["name", c.name]);
      if (c.defaultBranch !== undefined)
        cols.push(["default_branch", c.defaultBranch]);
      if (c.hook !== undefined)
        cols.push(["hook_json", JSON.stringify(c.hook)]);
      if (!cols.length) return;
      run(
        `UPDATE repos SET ${cols.map(([k]) => k + " = ?").join(", ")} WHERE id = ?`,
        ...cols.map(([, v]) => v),
        id,
      );
    },
    removeRepo(id: string) {
      run(
        "UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE repo_id = ? AND status = 'queued'",
        now(),
        id,
      );
      run("DELETE FROM feedback WHERE repo_id = ?", id);
      run("DELETE FROM pulls WHERE repo_id = ?", id);
      run("DELETE FROM repos WHERE id = ?", id);
      // Polling progress, the last settings file read, a baseline still to
      // take and per-pull-request notes kept in meta.
      for (const prefix of [
        `poll:${id}`,
        `settings-file:${id}`,
        `baseline-pending:${id}`,
        `refused:${id}:`,
      ])
        deleteMetaWithPrefix(prefix);
    },

    // ---------- pull request state ----------
    // After a switch to polling, what webhooks left of drafts and labels is
    // stale; polling learns them again.
    forgetSeen: () => run("UPDATE pulls SET seen_json = NULL"),
    seenHead(repoId: string, pr: number) {
      const row = one(
        "SELECT last_seen_head FROM pulls WHERE repo_id = ? AND pr = ?",
        repoId,
        pr,
      );
      return row?.last_seen_head ? String(row.last_seen_head) : null;
    },
    pull(repoId: string, pr: number, shadow = false): PullState {
      const r = one(
        "SELECT * FROM pulls WHERE repo_id = ? AND pr = ?",
        repoId,
        pr,
      );
      const head = shadow ? r?.shadow_head : r?.last_reviewed_head;
      return {
        lastSeenHead: r?.last_seen_head ? String(r.last_seen_head) : null,
        lastReviewedHead: head ? String(head) : null,
        memory: json(shadow ? r?.shadow_memory : r?.memory_json, {
          issues: [],
          dependencies: [],
          incomplete: false,
        }),
        publish: json(shadow ? null : r?.publish_json, { inlineKeys: [] }),
        paused: !!r?.paused,
        seen: json(r?.seen_json, null),
      };
    },
    setPull(repoId: string, pr: number, c: Partial<PullState>, shadow = false) {
      run(
        "INSERT OR IGNORE INTO pulls (repo_id, pr) VALUES (?, ?)",
        repoId,
        pr,
      );
      if (c.lastSeenHead !== undefined)
        run(
          "UPDATE pulls SET last_seen_head = ? WHERE repo_id = ? AND pr = ?",
          c.lastSeenHead,
          repoId,
          pr,
        );
      if (c.lastReviewedHead !== undefined)
        run(
          shadow
            ? "UPDATE pulls SET shadow_head = ? WHERE repo_id = ? AND pr = ?"
            : "UPDATE pulls SET last_reviewed_head = ? WHERE repo_id = ? AND pr = ?",
          c.lastReviewedHead,
          repoId,
          pr,
        );
      if (c.memory !== undefined)
        run(
          shadow
            ? "UPDATE pulls SET shadow_memory = ? WHERE repo_id = ? AND pr = ?"
            : "UPDATE pulls SET memory_json = ? WHERE repo_id = ? AND pr = ?",
          JSON.stringify(c.memory),
          repoId,
          pr,
        );
      if (c.publish !== undefined)
        run(
          "UPDATE pulls SET publish_json = ? WHERE repo_id = ? AND pr = ?",
          JSON.stringify(c.publish),
          repoId,
          pr,
        );
      if (c.paused !== undefined)
        run(
          "UPDATE pulls SET paused = ? WHERE repo_id = ? AND pr = ?",
          c.paused ? 1 : 0,
          repoId,
          pr,
        );
      if (c.seen !== undefined)
        run(
          "UPDATE pulls SET seen_json = ? WHERE repo_id = ? AND pr = ?",
          c.seen ? JSON.stringify(c.seen) : null,
          repoId,
          pr,
        );
    },

    recordFeedback(f: Feedback) {
      run(
        `INSERT INTO feedback VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repo_id, pr, issue, shadow) DO UPDATE SET json = excluded.json
         WHERE json_extract(excluded.json, '$.source') IS NULL
            OR (json_extract(feedback.json, '$.source') = 'comment'
                AND json_extract(excluded.json, '$.at') > json_extract(feedback.json, '$.at'))`,
        f.repoId,
        f.pr,
        f.id,
        Number(f.shadow),
        JSON.stringify(f),
      );
    },
    feedback: () =>
      all(
        "SELECT json FROM feedback ORDER BY json_extract(json, '$.at') DESC, rowid DESC",
      ).map((row) => JSON.parse(String(row.json)) as Feedback),
    // ---------- reviews and events ----------
    addReview(v: Review) {
      run(
        "INSERT INTO reviews (id, repo_id, pr, at, json) VALUES (?, ?, ?, ?, ?)",
        v.id,
        v.repoId,
        v.pr,
        v.at,
        JSON.stringify(v),
      );
    },
    // Give reviews priced as unknown a cost once their model's price is
    // known. Returns how many changed.
    fillMissingCosts(costFor: (v: Review) => number | null) {
      let changed = 0;
      for (const r of all("SELECT id, json FROM reviews")) {
        const v = JSON.parse(String(r.json)) as Review;
        if (v.cost !== null || (v.status !== "done" && !v.usage?.length))
          continue;
        const cost = costFor(v);
        if (cost === null) continue;
        run(
          "UPDATE reviews SET json = ? WHERE id = ?",
          JSON.stringify({ ...v, cost }),
          String(r.id),
        );
        changed++;
      }
      return changed;
    },
    reviews: (sinceIso: string) =>
      all(
        "SELECT json FROM reviews WHERE at > ? ORDER BY at DESC",
        sinceIso,
      ).map((r) => JSON.parse(String(r.json)) as Review),
    review: (id: string) => {
      const r = one("SELECT json FROM reviews WHERE id = ?", id);
      return r ? (JSON.parse(String(r.json)) as Review) : null;
    },
    addEvent(e: Omit<TriggerEvent, "id" | "at"> & { at?: string }) {
      const id = randomUUID();
      run(
        "INSERT INTO events (id, repo_id, pr, at, event, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id,
        e.repoId,
        e.pr,
        e.at ?? now(),
        e.event,
        e.outcome,
        e.detail,
      );
      return id;
    },
    eventTime(id: string) {
      const row = one("SELECT at FROM events WHERE id = ?", id);
      return row ? Date.parse(String(row.at)) : undefined;
    },
    setEvent: (id: string, outcome: TriggerEvent["outcome"], detail: string) =>
      run(
        "UPDATE events SET outcome = ?, detail = ? WHERE id = ?",
        outcome,
        detail,
        id,
      ),
    events: (sinceIso: string) =>
      all("SELECT * FROM events WHERE at > ? ORDER BY at DESC", sinceIso).map(
        toEvent,
      ),
    // One pull request's latest events and reviews, newest first, for the
    // pull request check.
    pullEvents: (repoId: string, pr: number, limit: number) =>
      all(
        "SELECT * FROM events WHERE repo_id = ? AND pr = ? ORDER BY at DESC LIMIT ?",
        repoId,
        pr,
        limit,
      ).map(toEvent),
    pullReviews: (repoId: string, pr: number) =>
      all(
        "SELECT json FROM reviews WHERE repo_id = ? AND pr = ? ORDER BY at DESC",
        repoId,
        pr,
      ).map((r) => JSON.parse(String(r.json)) as Review),

    // ---------- webhook deliveries ----------
    // True the first time a delivery ID is seen. Forgets IDs after a week.
    firstDelivery(id: string) {
      run(
        "DELETE FROM deliveries WHERE at < ?",
        new Date(Date.now() - DELIVERY_MEMORY_MS).toISOString(),
      );
      return (
        Number(
          run(
            "INSERT OR IGNORE INTO deliveries (id, at) VALUES (?, ?)",
            id,
            now(),
          ).changes,
        ) > 0
      );
    },
    // A delivery that could not be handled may be sent again and acted on.
    forgetDelivery(id: string) {
      run("DELETE FROM deliveries WHERE id = ?", id);
    },

    // ---------- jobs ----------
    // Record a queued trigger event and its job together.
    queue(
      e: { repoId: string; pr: number; event: string; detail: string },
      kind: JobKind,
      delayMs = 0,
      question: string | null = null,
    ) {
      return transaction(() => {
        const eventId = this.addEvent({ ...e, outcome: "queued" });
        this.enqueue(e.repoId, e.pr, kind, delayMs, eventId, question);
        return eventId;
      });
    },
    // One queued job per pull request: a new trigger moves it later (settle
    // time) and can upgrade it to a full review, but never adds a second one.
    enqueue(
      repoId: string,
      pr: number,
      kind: JobKind,
      delayMs: number,
      eventId: string | null,
      question: string | null = null,
    ) {
      const runAfter = new Date(Date.now() + delayMs).toISOString();
      const shadow = Number(this.repo(repoId)?.options?.shadow ?? false);
      const queued =
        kind !== "question" &&
        one(
          "SELECT * FROM jobs WHERE repo_id = ? AND pr = ? AND kind != 'question' AND status = 'queued' AND shadow = ?",
          repoId,
          pr,
          shadow,
        );
      if (queued) {
        const old = toJob(queued);
        const next = RANK[kind] > RANK[old.kind] ? kind : old.kind;
        if (old.eventId && eventId && old.eventId !== eventId)
          run(
            "UPDATE events SET outcome = 'skipped', detail = 'Folded into a later review' WHERE id = ? AND outcome = 'queued'",
            old.eventId,
          );
        run(
          "UPDATE jobs SET kind = ?, run_after = ?, event_id = COALESCE(?, event_id), updated_at = ? WHERE id = ?",
          next,
          runAfter,
          eventId,
          now(),
          old.id,
        );
        return old.id;
      }
      const id = randomUUID();
      run(
        "INSERT INTO jobs (id, repo_id, pr, kind, status, run_after, event_id, created_at, updated_at, question, shadow) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)",
        id,
        repoId,
        pr,
        kind,
        runAfter,
        eventId,
        now(),
        now(),
        question,
        shadow,
      );
      return id;
    },
    // Claim the next due job whose pull request has nothing running.
    claimJob(): Job | null {
      const r = one(
        `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ?
         WHERE id = (
           SELECT j.id FROM jobs j
           WHERE j.status = 'queued' AND j.run_after <= ?
             AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.status = 'running' AND r.repo_id = j.repo_id AND r.pr = j.pr)
           ORDER BY j.run_after LIMIT 1)
         RETURNING *`,
        now(),
        now(),
      );
      return r ? toJob(r) : null;
    },
    finishJob(
      id: string,
      status: "done" | "failed" | "cancelled",
      reviewId: string | null,
      error: string | null,
    ) {
      run(
        "UPDATE jobs SET status = ?, review_id = ?, error = ?, updated_at = ? WHERE id = ?",
        status,
        reviewId,
        error,
        now(),
        id,
      );
    },
    retryJob(id: string, delayMs: number, error: string) {
      transaction(() => {
        run(
          "UPDATE jobs SET status = 'queued', run_after = ?, error = ?, updated_at = ? WHERE id = ?",
          new Date(Date.now() + delayMs).toISOString(),
          error,
          now(),
          id,
        );
        absorbQueued(id);
      });
    },
    job: (id: string) => {
      const r = one("SELECT * FROM jobs WHERE id = ?", id);
      return r ? toJob(r) : null;
    },
    hasQueued: (repoId: string, pr: number) =>
      !!one(
        "SELECT 1 FROM jobs WHERE repo_id = ? AND pr = ? AND kind != 'question' AND status IN ('queued', 'running')",
        repoId,
        pr,
      ),
    // A running review is pinned to its old head. Only a waiting review
    // can absorb a missed webhook without queuing another job.
    waitingReview: (repoId: string, pr: number, shadow: boolean) =>
      !!one(
        "SELECT 1 FROM jobs WHERE repo_id = ? AND pr = ? AND shadow = ? AND kind != 'question' AND status = 'queued'",
        repoId,
        pr,
        Number(shadow),
      ),
    // The review job queued or running for a pull request, if any.
    activeJob(repoId: string, pr: number): Job | null {
      const r = one(
        "SELECT * FROM jobs WHERE repo_id = ? AND pr = ? AND kind != 'question' AND status IN ('queued', 'running') ORDER BY status = 'running' DESC, run_after LIMIT 1",
        repoId,
        pr,
      );
      return r ? toJob(r) : null;
    },
    // Jobs due now, for tests waiting until the queue is empty.
    dueJobs: () =>
      Number(
        one(
          "SELECT COUNT(*) n FROM jobs WHERE status = 'queued' AND run_after <= ?",
          now(),
        )?.n ?? 0,
      ),
    // A closed pull request: drop its queued jobs and say why on their events.
    cancelJobs(repoId: string, pr: number) {
      transaction(() => {
        run(
          "UPDATE events SET outcome = 'skipped', detail = 'Pull request closed' WHERE outcome = 'queued' AND id IN (SELECT event_id FROM jobs WHERE repo_id = ? AND pr = ? AND status = 'queued')",
          repoId,
          pr,
        );
        run(
          "UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE repo_id = ? AND pr = ? AND status = 'queued'",
          now(),
          repoId,
          pr,
        );
      });
    },
    // After a restart, work that was running never finished: queue it again.
    requeueRunning() {
      transaction(() => {
        const ids = all("SELECT id FROM jobs WHERE status = 'running'").map(
          (r) => String(r.id),
        );
        run(
          "UPDATE jobs SET status = 'queued', updated_at = ? WHERE status = 'running'",
          now(),
        );
        for (const id of ids) absorbQueued(id);
      });
    },
  };
}
