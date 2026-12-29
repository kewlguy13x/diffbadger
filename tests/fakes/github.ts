// In-memory fake of the GitHub REST API and the GitHub App manifest web flow, for
// tests and the end-to-end UI run. One node:http server serves both:
//   API: http://127.0.0.1:{port}/api   (GitHubAppConfig.apiUrl, convertManifest)
//   Web: http://127.0.0.1:{port}/web   (GitHubAppConfig.webUrl, manifestFormUrl, installUrl)
// Controls seed repositories and drive pull requests; the ones that map to a
// webhook event sign and POST it to the App's hook URL and record the delivery.
import {
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  verify,
  type KeyObject,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { structuredPatch } from "diff";

type Tree = Map<string, string>;
type Files = Record<string, string | null>; // null deletes the file

export type PermissionLevel =
  "admin" | "maintain" | "write" | "triage" | "read";

export type FakeManifest = {
  name?: string;
  url?: string;
  hook_attributes?: { url?: string; active?: boolean };
  redirect_url?: string;
  setup_url?: string;
  setup_on_update?: boolean;
  public?: boolean;
  default_permissions?: Record<string, string>;
  default_events?: string[];
};

export type FakeApp = {
  id: number;
  slug: string;
  name: string;
  owner: string;
  manifest: FakeManifest;
  privateKey: string; // PKCS#1 PEM, as GitHub returns it
  publicKey: KeyObject;
  webhookSecret: string;
  clientId: string;
};

export type FakeInstallation = {
  id: number;
  appId: number;
  account: string;
  createdAt: string;
};

export type FakeCommit = {
  sha: string;
  repoId: number;
  parents: string[];
  tree: Tree;
  message: string;
  date: string;
};

export type FakeRepo = {
  id: number;
  owner: string;
  name: string;
  formerNames: string[]; // owner/name pairs before renames, answered with redirects
  defaultBranch: string;
  branches: Map<string, string>; // branch name to commit SHA
  labels: Map<string, { name: string; color: string; description: string }>;
  permissions: Map<string, PermissionLevel>;
  nextNumber: number;
};

export type FakePull = {
  repo: FakeRepo;
  number: number;
  title: string;
  body: string;
  author: string;
  authorType: "User" | "Bot";
  head: string;
  base: string;
  draft: boolean;
  state: "open" | "closed";
  labels: string[];
  labelEvents: {
    event: "labeled" | "unlabeled";
    name: string;
    actor: string;
  }[];
  headSha: string;
  baseSha: string;
  createdAt: string;
  updatedAt: string;
};

export type FakeComment = {
  id: number;
  repoId: number;
  pr: number;
  body: string;
  author: string;
  authorType: "User" | "Bot";
  createdAt: string;
  updatedAt: string;
};

export type FakeReviewComment = {
  parentId?: number;
  id: number;
  repoId: number;
  pr: number;
  body: string;
  author: string;
  path: string;
  line: number;
  side: string;
  commitId: string;
  createdAt: string;
};

export type FakeDelivery = {
  id: number;
  guid: string;
  appId: number;
  event: string;
  action: string | null;
  repositoryId: number | null;
  installationId: number | null;
  statusCode: number; // 0 when the receiver could not be reached
  deliveredAt: string;
  redelivery: boolean;
  body: string;
};

type FileDiff = {
  filename: string;
  previous_filename?: string;
  status: "added" | "removed" | "modified" | "renamed";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  sha: string;
};

type Reply = {
  status: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
};

const NOT_FOUND: Reply = {
  status: 404,
  json: {
    message: "Not Found",
    documentation_url: "https://docs.github.com/rest",
  },
};

function slugify(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function blobSha(content: string) {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest("hex");
}

function isBinary(content: string) {
  return content.includes("\0");
}

// Unified diff hunks starting at "@@", the shape GitHub puts in a file's patch field.
function patchFor(
  before: string,
  after: string,
): { patch?: string; additions: number; deletions: number } {
  const { hunks } = structuredPatch("a", "b", before, after, "", "", {
    context: 3,
  });
  if (hunks.length === 0) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  const text = hunks.map((h) => {
    // Git writes the start as 0 when a side has no lines, as for a new or deleted file.
    const oldStart = h.oldLines === 0 ? h.oldStart - 1 : h.oldStart;
    const newStart = h.newLines === 0 ? h.newStart - 1 : h.newStart;
    for (const line of h.lines) {
      if (line.startsWith("+")) additions++;
      else if (line.startsWith("-")) deletions++;
    }
    return [
      `@@ -${oldStart},${h.oldLines} +${newStart},${h.newLines} @@`,
      ...h.lines,
    ].join("\n");
  });
  return { patch: text.join("\n"), additions, deletions };
}

// New-side line numbers a review comment may target: added and context lines.
function rightSideLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let next = 0;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) next = Number(hunk[1]);
    else if (line.startsWith("+") || line.startsWith(" ")) lines.add(next++);
  }
  return lines;
}

function diffTrees(from: Tree, to: Tree): FileDiff[] {
  const files: FileDiff[] = [];
  const added = [...to.keys()].filter((p) => !from.has(p));
  const removed = [...from.keys()].filter((p) => !to.has(p));
  // Exact-content renames, as GitHub reports them for unchanged moved files.
  const renamedFrom = new Map<string, string>();
  for (const path of added) {
    const source = removed.find(
      (r) => !renamedFrom.has(r) && from.get(r) === to.get(path),
    );
    if (source !== undefined) renamedFrom.set(source, path);
  }
  const renamedTo = new Map([...renamedFrom].map(([a, b]) => [b, a]));

  for (const path of new Set([...from.keys(), ...to.keys()])) {
    const before = from.get(path);
    const after = to.get(path);
    if (before === after || renamedFrom.has(path)) continue;
    const previous = renamedTo.get(path);
    if (previous !== undefined) {
      files.push({
        filename: path,
        previous_filename: previous,
        status: "renamed",
        additions: 0,
        deletions: 0,
        changes: 0,
        sha: blobSha(after ?? ""),
      });
      continue;
    }
    const status =
      before === undefined
        ? "added"
        : after === undefined
          ? "removed"
          : "modified";
    const binary = isBinary(before ?? "") || isBinary(after ?? "");
    const diff = binary
      ? { additions: 0, deletions: 0 }
      : patchFor(before ?? "", after ?? "");
    const file: FileDiff = {
      filename: path,
      status,
      additions: diff.additions,
      deletions: diff.deletions,
      changes: diff.additions + diff.deletions,
      sha: blobSha(after ?? before ?? ""),
    };
    if ("patch" in diff && diff.patch !== undefined) file.patch = diff.patch;
    files.push(file);
  }
  return files.sort((a, b) => (a.filename < b.filename ? -1 : 1));
}

function applyFiles(
  tree: Tree,
  files: Files = {},
  renames: Record<string, string> = {},
): Tree {
  const next = new Map(tree);
  for (const [from, to] of Object.entries(renames)) {
    const content = next.get(from);
    if (content === undefined) throw new Error(`No file ${from} to rename`);
    next.delete(from);
    next.set(to, content);
  }
  for (const [path, content] of Object.entries(files)) {
    if (content === null) next.delete(path);
    else next.set(path, content);
  }
  return next;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function parseJson(body: Buffer): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body.toString("utf8") || "{}");
    return value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function bearer(req: IncomingMessage) {
  return /^(?:Bearer|token)\s+(.+)$/i.exec(
    req.headers.authorization ?? "",
  )?.[1];
}

export async function startFakeGitHub(
  options: { port?: number; appOwner?: string } = {},
) {
  let origin = "";
  let counter = 0;
  const pending = new Set<Promise<unknown>>();

  const state = {
    apps: new Map<number, FakeApp>(),
    manifestCodes: new Map<
      string,
      { manifest: FakeManifest; owner?: string }
    >(),
    installations: new Map<number, FakeInstallation>(),
    tokens: new Map<string, { installationId: number; expiresAt: number }>(),
    tokensIssued: 0,
    repos: new Map<number, FakeRepo>(),
    commits: new Map<string, FakeCommit>(),
    pulls: [] as FakePull[],
    comments: [] as FakeComment[],
    reviewComments: [] as FakeReviewComment[],
    deliveries: [] as FakeDelivery[],
    requests: [] as { method: string; path: string; status: number }[],
    // Caps per_page on every list endpoint, so tests can force pagination.
    maxPerPage: 100,
    // Requests whose path contains path get status instead, times times.
    failures: [] as {
      path: string;
      status: number;
      times: number;
      headers?: Record<string, string>;
      message?: string;
    }[],
    // Issues by "repoId:number", for linked issue lookups.
    issues: new Map<string, { title: string; body: string }>(),
    // When set, recursive trees come back marked truncated, as GitHub does
    // for very large repositories.
    truncateTrees: false,
    tokenTtlMs: 60 * 60_000,
    // When set, deliveries are recorded with this status instead of being sent.
    failDeliveriesWith: null as number | null,
  };

  const nextId = () => ++counter;
  const now = () => new Date().toISOString();
  const apiUrl = () => `${origin}/api`;
  const webUrl = () => `${origin}/web`;

  // ---------- Git model ----------

  function newCommit(
    repo: FakeRepo,
    parents: string[],
    tree: Tree,
    message: string,
  ): string {
    const sha = createHash("sha1")
      .update(`${repo.id}:${nextId()}:${randomUUID()}`)
      .digest("hex");
    state.commits.set(sha, {
      sha,
      repoId: repo.id,
      parents,
      tree,
      message,
      date: now(),
    });
    return sha;
  }

  function commitOf(sha: string) {
    const commit = state.commits.get(sha);
    if (!commit) throw new Error(`Unknown commit ${sha}`);
    return commit;
  }

  function ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const queue = [sha];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      queue.push(...(state.commits.get(current)?.parents ?? []));
    }
    return seen;
  }

  function mergeBase(a: string, b: string): string | undefined {
    const reachable = ancestors(a);
    const queue = [b];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (reachable.has(current)) return current;
      if (seen.has(current)) continue;
      seen.add(current);
      queue.push(...(state.commits.get(current)?.parents ?? []));
    }
    return undefined;
  }

  function resolveRef(repo: FakeRepo, ref: string): string | undefined {
    const branch = repo.branches.get(ref.replace(/^refs\/heads\//, ""));
    if (branch) return branch;
    const commit = state.commits.get(ref);
    return commit && commit.repoId === repo.id ? ref : undefined;
  }

  function commitOnBranch(
    repo: FakeRepo,
    branch: string,
    change: {
      files?: Files;
      renames?: Record<string, string>;
      message?: string;
      parent?: string;
    },
  ): string {
    const tip = repo.branches.get(branch);
    if (!tip)
      throw new Error(`No branch ${branch} in ${repo.owner}/${repo.name}`);
    const tree = applyFiles(commitOf(tip).tree, change.files, change.renames);
    const sha = newCommit(
      repo,
      [change.parent ?? tip],
      tree,
      change.message ?? `Update ${branch}`,
    );
    repo.branches.set(branch, sha);
    return sha;
  }

  // The pull request diff: the merge base with the target branch against the commit.
  function pullDiff(pull: FakePull, sha = pull.headSha): FileDiff[] {
    const baseTip = pull.repo.branches.get(pull.base) ?? pull.baseSha;
    const base = mergeBase(sha, baseTip) ?? baseTip;
    return diffTrees(commitOf(base).tree, commitOf(sha).tree);
  }

  // ---------- JSON shapes ----------

  function fullName(repo: FakeRepo) {
    return `${repo.owner}/${repo.name}`;
  }

  function repoJson(repo: FakeRepo) {
    return {
      id: repo.id,
      node_id: `R_${repo.id}`,
      name: repo.name,
      full_name: fullName(repo),
      owner: { login: repo.owner, type: "Organization" },
      private: true,
      default_branch: repo.defaultBranch,
      html_url: `${webUrl()}/${fullName(repo)}`,
      url: `${apiUrl()}/repos/${fullName(repo)}`,
    };
  }

  function labelJson(repo: FakeRepo, name: string) {
    const label = repo.labels.get(name) ?? {
      name,
      color: "ededed",
      description: "",
    };
    return {
      id: 0,
      name: label.name,
      color: label.color,
      description: label.description || null,
      default: false,
    };
  }

  function userJson(login: string, type: string) {
    return { login, type, id: 0 };
  }

  function pullJson(p: FakePull) {
    return {
      id: p.repo.id * 10_000 + p.number,
      number: p.number,
      state: p.state,
      title: p.title,
      body: p.body || null,
      draft: p.draft,
      merged: false,
      html_url: `${webUrl()}/${fullName(p.repo)}/pull/${p.number}`,
      url: `${apiUrl()}/repos/${fullName(p.repo)}/pulls/${p.number}`,
      user: userJson(p.author, p.authorType),
      labels: p.labels.map((name) => labelJson(p.repo, name)),
      head: {
        ref: p.head,
        sha: p.headSha,
        label: `${p.repo.owner}:${p.head}`,
        repo: repoJson(p.repo),
      },
      base: {
        ref: p.base,
        sha: p.baseSha,
        label: `${p.repo.owner}:${p.base}`,
        repo: repoJson(p.repo),
      },
      created_at: p.createdAt,
      updated_at: p.updatedAt,
      closed_at: p.state === "closed" ? p.updatedAt : null,
    };
  }

  function commentJson(c: FakeComment, repo: FakeRepo) {
    return {
      id: c.id,
      body: c.body,
      user: userJson(c.author, c.authorType),
      created_at: c.createdAt,
      updated_at: c.updatedAt,
      html_url: `${webUrl()}/${fullName(repo)}/pull/${c.pr}#issuecomment-${c.id}`,
    };
  }

  function reviewCommentJson(c: FakeReviewComment) {
    return {
      id: c.id,
      body: c.body,
      path: c.path,
      line: c.line,
      side: c.side,
      commit_id: c.commitId,
      in_reply_to_id: c.parentId,
      user: userJson(c.author, c.author.endsWith("[bot]") ? "Bot" : "User"),
      created_at: c.createdAt,
    };
  }

  function installationJson(i: FakeInstallation) {
    const app = state.apps.get(i.appId);
    return {
      id: i.id,
      account: { login: i.account, type: "Organization" },
      app_id: i.appId,
      app_slug: app?.slug,
      target_type: "Organization",
      repository_selection: "all",
      suspended_at: null,
      created_at: i.createdAt,
    };
  }

  function deliveryJson(d: FakeDelivery) {
    const ok = d.statusCode >= 200 && d.statusCode < 300;
    return {
      id: d.id,
      guid: d.guid,
      delivered_at: d.deliveredAt,
      redelivery: d.redelivery,
      duration: 0.01,
      status: ok
        ? "OK"
        : d.statusCode === 0
          ? "Connection refused"
          : `HTTP ${d.statusCode}`,
      status_code: d.statusCode,
      event: d.event,
      action: d.action,
      installation_id: d.installationId,
      repository_id: d.repositoryId,
    };
  }

  // ---------- Webhooks ----------

  function installationFor(app: FakeApp, repo: FakeRepo) {
    return [...state.installations.values()].find(
      (i) => i.appId === app.id && i.account === repo.owner,
    );
  }

  async function deliver(
    app: FakeApp,
    delivery: Omit<FakeDelivery, "id" | "statusCode" | "deliveredAt">,
  ) {
    const hookUrl = app.manifest.hook_attributes?.url;
    let statusCode = 0;
    if (state.failDeliveriesWith !== null)
      statusCode = state.failDeliveriesWith;
    else if (hookUrl) {
      try {
        const res = await fetch(hookUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "GitHub-Hookshot/fake",
            "x-github-event": delivery.event,
            "x-github-delivery": delivery.guid,
            "x-github-hook-installation-target-type": "integration",
            "x-github-hook-installation-target-id": String(app.id),
            "x-hub-signature-256": `sha256=${createHmac("sha256", app.webhookSecret).update(delivery.body).digest("hex")}`,
          },
          body: delivery.body,
          signal: AbortSignal.timeout(10_000),
        });
        await res.arrayBuffer();
        statusCode = res.status;
      } catch {
        statusCode = 0;
      }
    }
    const record: FakeDelivery = {
      ...delivery,
      id: nextId(),
      statusCode,
      deliveredAt: now(),
    };
    state.deliveries.push(record);
    return record;
  }

  // Sends the event to every App installed on the repository (or every App, for repo null).
  async function emit(
    repo: FakeRepo | null,
    event: string,
    payload: Record<string, unknown>,
  ) {
    for (const app of state.apps.values()) {
      if (
        !app.manifest.hook_attributes?.url ||
        app.manifest.hook_attributes.active === false
      )
        continue;
      const installation = repo ? installationFor(app, repo) : undefined;
      if (repo && !installation) continue;
      const body = JSON.stringify({
        ...payload,
        ...(repo ? { repository: repoJson(repo) } : {}),
        ...(installation
          ? {
              installation: {
                id: installation.id,
                node_id: `I_${installation.id}`,
              },
            }
          : {}),
      });
      await deliver(app, {
        guid: randomUUID(),
        appId: app.id,
        event,
        action: typeof payload.action === "string" ? payload.action : null,
        repositoryId: repo?.id ?? null,
        installationId: installation?.id ?? null,
        redelivery: false,
        body,
      });
    }
  }

  // Events caused by API calls are sent in the background, as GitHub does.
  function emitLater(
    repo: FakeRepo,
    event: string,
    payload: Record<string, unknown>,
  ) {
    const work = emit(repo, event, payload).finally(() => pending.delete(work));
    pending.add(work);
  }

  function pullEvent(
    p: FakePull,
    action: string,
    extra: Record<string, unknown> = {},
    actor?: string,
  ) {
    return emit(p.repo, "pull_request", {
      action,
      number: p.number,
      pull_request: pullJson(p),
      sender: userJson(actor ?? p.author, actor ? "User" : p.authorType),
      ...extra,
    });
  }

  function commentPayload(p: FakePull, c: FakeComment) {
    return {
      action: "created",
      issue: {
        number: p.number,
        title: p.title,
        state: p.state,
        user: userJson(p.author, p.authorType),
        pull_request: {
          url: `${apiUrl()}/repos/${fullName(p.repo)}/pulls/${p.number}`,
        },
      },
      comment: commentJson(c, p.repo),
      sender: userJson(c.author, c.authorType),
    };
  }

  // ---------- Apps and auth ----------

  function registerApp(
    manifest: FakeManifest,
    owner = options.appOwner ?? "fake-owner",
  ): FakeApp {
    const name = manifest.name ?? "DiffBadger";
    let slug = slugify(name);
    const taken = new Set([...state.apps.values()].map((a) => a.slug));
    for (let n = 2; taken.has(slug); n++) slug = `${slugify(name)}-${n}`;
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const app: FakeApp = {
      id: 100 + nextId(),
      slug,
      name,
      owner,
      manifest,
      privateKey,
      publicKey: createPublicKey(publicKey),
      webhookSecret: randomBytes(20).toString("hex"),
      clientId: `Iv1.${randomBytes(8).toString("hex")}`,
    };
    state.apps.set(app.id, app);
    return app;
  }

  // Installs the App on each account that owns a seeded repository (or on one account).
  function install(app: FakeApp, account?: string) {
    const accounts = account
      ? [account]
      : [...new Set([...state.repos.values()].map((r) => r.owner))].sort();
    const result: { installation: FakeInstallation; created: boolean }[] = [];
    for (const login of accounts) {
      const existing = [...state.installations.values()].find(
        (i) => i.appId === app.id && i.account === login,
      );
      if (existing) {
        result.push({ installation: existing, created: false });
        continue;
      }
      const installation: FakeInstallation = {
        id: 1000 + nextId(),
        appId: app.id,
        account: login,
        createdAt: now(),
      };
      state.installations.set(installation.id, installation);
      result.push({ installation, created: true });
    }
    return result;
  }

  function appFromJwt(req: IncomingMessage): FakeApp | undefined {
    const token = bearer(req);
    const parts = token?.split(".") ?? [];
    if (parts.length !== 3) return undefined;
    let header: { alg?: string };
    let claims: { iss?: string | number; iat?: number; exp?: number };
    try {
      header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch {
      return undefined;
    }
    if (header.alg !== "RS256") return undefined;
    const app = state.apps.get(Number(claims.iss));
    if (!app) return undefined;
    const signed = verify(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      app.publicKey,
      Buffer.from(parts[2], "base64url"),
    );
    const seconds = Date.now() / 1000;
    if (
      !signed ||
      typeof claims.exp !== "number" ||
      typeof claims.iat !== "number"
    )
      return undefined;
    // Like GitHub: not expired, at most 10 minutes out, and not issued in the future.
    if (
      claims.exp <= seconds ||
      claims.exp > seconds + 600 ||
      claims.iat > seconds + 60
    )
      return undefined;
    return app;
  }

  function installationFromToken(
    req: IncomingMessage,
  ): FakeInstallation | undefined {
    const token = bearer(req);
    const entry = token ? state.tokens.get(token) : undefined;
    if (!entry || entry.expiresAt <= Date.now()) return undefined;
    return state.installations.get(entry.installationId);
  }

  // ---------- Pagination ----------

  function paged(
    url: URL,
    items: unknown[],
    wrap?: (page: unknown[]) => unknown,
  ): Reply {
    const requested = Number(url.searchParams.get("per_page")) || 30;
    const perPage = Math.max(1, Math.min(requested, 100, state.maxPerPage));
    const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
    const last = Math.max(1, Math.ceil(items.length / perPage));
    const slice = items.slice((page - 1) * perPage, page * perPage);
    const link = (n: number, rel: string) => {
      const target = new URL(url);
      target.searchParams.set("page", String(n));
      return `<${target}>; rel="${rel}"`;
    };
    const links: string[] = [];
    if (page < last) links.push(link(page + 1, "next"), link(last, "last"));
    if (page > 1) links.push(link(page - 1, "prev"), link(1, "first"));
    return {
      status: 200,
      json: wrap ? wrap(slice) : slice,
      headers: links.length > 0 ? { link: links.join(", ") } : {},
    };
  }

  // ---------- Routes ----------

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", origin);
    const method = req.method ?? "GET";
    const body = await readBody(req);
    let reply: Reply;
    const failure = state.failures.find(
      (f) => f.times > 0 && url.pathname.includes(f.path),
    );
    if (failure) {
      failure.times--;
      reply = {
        status: failure.status,
        json: { message: failure.message ?? "Injected failure" },
        headers: failure.headers,
      };
    } else if (url.pathname.startsWith("/api/"))
      reply = await apiRoutes(method, url, url.pathname.slice(4), req, body);
    else if (url.pathname.startsWith("/web/"))
      reply = webRoutes(method, url, url.pathname.slice(4), body);
    else reply = NOT_FOUND;
    state.requests.push({
      method,
      path: url.pathname + url.search,
      status: reply.status,
    });
    const headers: Record<string, string> = { ...reply.headers };
    let payload = "";
    if (reply.json !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      payload = JSON.stringify(reply.json);
    } else if (reply.text !== undefined) {
      headers["content-type"] ??= "text/html; charset=utf-8";
      payload = reply.text;
    }
    res.writeHead(reply.status, headers);
    res.end(payload);
  }

  function webRoutes(
    method: string,
    url: URL,
    path: string,
    body: Buffer,
  ): Reply {
    let m: RegExpExecArray | null;
    if (
      method === "POST" &&
      (m = /^\/(?:organizations\/([^/]+)\/)?settings\/apps\/new$/.exec(path))
    ) {
      let manifest: FakeManifest;
      try {
        manifest = JSON.parse(
          new URLSearchParams(body.toString("utf8")).get("manifest") ?? "",
        );
      } catch {
        return { status: 400, text: "Invalid manifest" };
      }
      if (!manifest.redirect_url)
        return { status: 400, text: "The manifest needs a redirect_url" };
      const code = randomBytes(10).toString("hex");
      state.manifestCodes.set(code, { manifest, owner: m[1] });
      const target = new URL(manifest.redirect_url);
      target.searchParams.set("code", code);
      const requestState = url.searchParams.get("state");
      if (requestState) target.searchParams.set("state", requestState);
      return { status: 302, headers: { location: target.toString() } };
    }
    if (
      method === "GET" &&
      (m = /^\/apps\/([^/]+)\/installations\/new$/.exec(path))
    ) {
      const app = [...state.apps.values()].find(
        (a) => a.slug === decodeURIComponent(m![1]),
      );
      if (!app) return { status: 404, text: "No such app" };
      const result = install(app, url.searchParams.get("account") ?? undefined);
      if (result.length === 0)
        return {
          status: 400,
          text: "No accounts with repositories to install on",
        };
      const setupUrl = app.manifest.setup_url;
      if (!setupUrl)
        return {
          status: 302,
          headers: { location: `${webUrl()}/apps/${app.slug}` },
        };
      const target = new URL(setupUrl);
      target.searchParams.set(
        "installation_id",
        String(result[0].installation.id),
      );
      target.searchParams.set(
        "setup_action",
        result[0].created ? "install" : "update",
      );
      return { status: 302, headers: { location: target.toString() } };
    }
    if (method === "GET" && (m = /^\/apps\/([^/]+)$/.exec(path))) {
      const app = [...state.apps.values()].find(
        (a) => a.slug === decodeURIComponent(m![1]),
      );
      return app
        ? { status: 200, text: `<h1>${app.name}</h1>` }
        : { status: 404, text: "No such app" };
    }
    return { status: 404, text: "Not Found" };
  }

  async function apiRoutes(
    method: string,
    url: URL,
    path: string,
    req: IncomingMessage,
    body: Buffer,
  ): Promise<Reply> {
    let m: RegExpExecArray | null;
    if (
      method === "POST" &&
      (m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path))
    ) {
      const pendingApp = state.manifestCodes.get(m[1]);
      if (!pendingApp) return NOT_FOUND;
      state.manifestCodes.delete(m[1]);
      const app = registerApp(pendingApp.manifest, pendingApp.owner);
      return {
        status: 201,
        json: {
          id: app.id,
          slug: app.slug,
          node_id: `A_${app.id}`,
          name: app.name,
          owner: { login: app.owner, type: "Organization" },
          html_url: `${webUrl()}/apps/${app.slug}`,
          client_id: app.clientId,
          client_secret: randomBytes(20).toString("hex"),
          webhook_secret: app.webhookSecret,
          pem: app.privateKey,
          permissions: app.manifest.default_permissions ?? {},
          events: app.manifest.default_events ?? [],
          created_at: now(),
        },
      };
    }

    if (path === "/app" || path.startsWith("/app/")) {
      const app = appFromJwt(req);
      if (!app)
        return {
          status: 401,
          json: { message: "A JSON web token could not be decoded" },
        };
      return appRoutes(method, url, path, app);
    }

    const installation = installationFromToken(req);
    if (!installation)
      return { status: 401, json: { message: "Bad credentials" } };
    const app = state.apps.get(installation.appId) as FakeApp;
    const visible = (repo: FakeRepo | undefined) =>
      repo && repo.owner === installation.account ? repo : undefined;

    if (method === "GET" && path === "/installation/repositories") {
      const repos = [...state.repos.values()]
        .filter((r) => r.owner === installation.account)
        .map(repoJson);
      return paged(url, repos, (page) => ({
        total_count: repos.length,
        repository_selection: "all",
        repositories: page,
      }));
    }
    if ((m = /^\/repositories\/(\d+)(\/.*)?$/.exec(path))) {
      const repo = visible(state.repos.get(Number(m[1])));
      if (!repo) return NOT_FOUND;
      if (!m[2])
        return method === "GET"
          ? { status: 200, json: repoJson(repo) }
          : NOT_FOUND;
      return repoRoutes(method, url, m[2], repo, app, body);
    }
    if ((m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path))) {
      const name = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
      const all = [...state.repos.values()];
      const repo = visible(all.find((r) => fullName(r) === name));
      if (!repo) {
        const moved = visible(all.find((r) => r.formerNames.includes(name)));
        if (!moved) return NOT_FOUND;
        // GitHub answers old names with a redirect to the repository ID route.
        const location = `${apiUrl()}/repositories/${moved.id}${m[3] ?? ""}${url.search}`;
        return {
          status: method === "GET" ? 301 : 307,
          headers: { location },
          json: { message: "Moved Permanently" },
        };
      }
      if (!m[3])
        return method === "GET"
          ? { status: 200, json: repoJson(repo) }
          : NOT_FOUND;
      return repoRoutes(method, url, m[3], repo, app, body);
    }
    return NOT_FOUND;
  }

  async function appRoutes(
    method: string,
    url: URL,
    path: string,
    app: FakeApp,
  ): Promise<Reply> {
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/app/installations") {
      const list = [...state.installations.values()]
        .filter((i) => i.appId === app.id)
        .map(installationJson);
      return paged(url, list);
    }
    if (
      method === "POST" &&
      (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path))
    ) {
      const installation = state.installations.get(Number(m[1]));
      if (!installation || installation.appId !== app.id) return NOT_FOUND;
      const token = `ghs_${randomBytes(18).toString("hex")}`;
      const expiresAt = Date.now() + state.tokenTtlMs;
      state.tokens.set(token, { installationId: installation.id, expiresAt });
      state.tokensIssued++;
      return {
        status: 201,
        json: {
          token,
          expires_at: new Date(expiresAt).toISOString(),
          permissions: {},
        },
      };
    }
    if (method === "GET" && path === "/app/hook/deliveries") {
      const list = state.deliveries
        .filter((d) => d.appId === app.id)
        .slice()
        .reverse()
        .map(deliveryJson);
      return paged(url, list);
    }
    if (
      method === "POST" &&
      (m = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(path))
    ) {
      const original = state.deliveries.find(
        (d) => d.id === Number(m![1]) && d.appId === app.id,
      );
      if (!original) return NOT_FOUND;
      await deliver(app, { ...original, redelivery: true });
      return { status: 202, json: {} };
    }
    return NOT_FOUND;
  }

  function repoRoutes(
    method: string,
    url: URL,
    rest: string,
    repo: FakeRepo,
    app: FakeApp,
    body: Buffer,
  ): Reply {
    const q = url.searchParams;
    const botLogin = `${app.slug}[bot]`;
    const pullOf = (n: string) =>
      state.pulls.find((p) => p.repo === repo && p.number === Number(n));
    let m: RegExpExecArray | null;

    if (method === "GET" && rest === "/pulls") {
      const wanted = q.get("state") ?? "open";
      const list = state.pulls
        .filter(
          (p) => p.repo === repo && (wanted === "all" || p.state === wanted),
        )
        .sort(
          (a, b) =>
            b.createdAt.localeCompare(a.createdAt) || b.number - a.number,
        );
      if (q.get("direction") === "asc") list.reverse();
      return paged(url, list.map(pullJson));
    }
    if (method === "GET" && (m = /^\/pulls\/(\d+)$/.exec(rest))) {
      const pull = pullOf(m[1]);
      return pull ? { status: 200, json: pullJson(pull) } : NOT_FOUND;
    }
    if (method === "GET" && (m = /^\/pulls\/(\d+)\/files$/.exec(rest))) {
      const pull = pullOf(m[1]);
      // Like GitHub, the list stops at 3000 files.
      return pull ? paged(url, pullDiff(pull).slice(0, 3000)) : NOT_FOUND;
    }
    if (method === "GET" && rest === "/pulls/comments") {
      const since = q.get("since");
      const list = state.reviewComments.filter(
        (c) => c.repoId === repo.id && (!since || c.createdAt >= since),
      );
      return paged(
        url,
        list.map((c) => ({
          ...reviewCommentJson(c),
          pull_request_url: `${apiUrl()}/repos/${fullName(repo)}/pulls/${c.pr}`,
        })),
      );
    }
    if ((m = /^\/pulls\/(\d+)\/comments$/.exec(rest))) {
      const pull = pullOf(m[1]);
      if (!pull) return NOT_FOUND;
      if (method === "GET") {
        const list = state.reviewComments.filter(
          (c) => c.repoId === repo.id && c.pr === pull.number,
        );
        return paged(url, list.map(reviewCommentJson));
      }
      if (method === "POST")
        return createReviewComment(pull, parseJson(body), botLogin);
    }
    if (method === "GET" && (m = /^\/compare\/(.+)$/.exec(rest))) {
      const [baseRef, headRef] = decodeURIComponent(m[1]).split("...");
      const base = resolveRef(repo, baseRef ?? "");
      const head = resolveRef(repo, headRef ?? "");
      if (!base || !head)
        return { status: 404, json: { message: "Not Found" } };
      const headHistory = ancestors(head);
      const status =
        base === head
          ? "identical"
          : headHistory.has(base)
            ? "ahead"
            : ancestors(base).has(head)
              ? "behind"
              : "diverged";
      const from = mergeBase(head, base) ?? base;
      const baseHistory = ancestors(base);
      const commits = [...headHistory]
        .filter((sha) => !baseHistory.has(sha))
        .map((sha) => ({
          sha,
          parents: commitOf(sha).parents.map((parent) => ({ sha: parent })),
        }));
      return {
        status: 200,
        json: {
          status,
          merge_base_commit: { sha: from },
          commits,
          files:
            status === "identical"
              ? []
              : diffTrees(commitOf(from).tree, commitOf(head).tree),
        },
      };
    }
    if (method === "GET" && (m = /^\/contents\/(.*)$/.exec(rest))) {
      const sha = resolveRef(repo, q.get("ref") ?? repo.defaultBranch);
      if (!sha) return NOT_FOUND;
      const filePath = m[1].split("/").map(decodeURIComponent).join("/");
      const tree = commitOf(sha).tree;
      const content = tree.get(filePath);
      if (content !== undefined) {
        return {
          status: 200,
          json: {
            type: "file",
            name: filePath.split("/").pop(),
            path: filePath,
            sha: blobSha(content),
            size: Buffer.byteLength(content),
            encoding: "base64",
            // GitHub wraps the base64 at 60 characters.
            content: (
              Buffer.from(content)
                .toString("base64")
                .match(/.{1,60}/g) ?? []
            ).join("\n"),
          },
        };
      }
      const prefix = filePath ? `${filePath}/` : "";
      const children = new Map<string, string>();
      for (const p of tree.keys()) {
        if (!p.startsWith(prefix)) continue;
        const [first, ...more] = p.slice(prefix.length).split("/");
        children.set(first, more.length > 0 ? "dir" : "file");
      }
      if (children.size === 0) return NOT_FOUND;
      return {
        status: 200,
        json: [...children].map(([name, type]) => ({
          type,
          name,
          path: prefix + name,
          sha: "",
        })),
      };
    }
    if (method === "GET" && (m = /^\/git\/trees\/(.+)$/.exec(rest))) {
      const ref = m[1].split("/").map(decodeURIComponent).join("/");
      const sha = resolveRef(repo, ref);
      if (!sha) return NOT_FOUND;
      const recursive = q.has("recursive");
      const entries = new Map<
        string,
        { path: string; type: string; mode: string; sha: string }
      >();
      for (const [p, content] of commitOf(sha).tree) {
        const parts = p.split("/");
        if (!recursive && parts.length > 1) {
          entries.set(parts[0], {
            path: parts[0],
            type: "tree",
            mode: "040000",
            sha: "",
          });
          continue;
        }
        for (let i = 1; i < parts.length; i++) {
          const dir = parts.slice(0, i).join("/");
          entries.set(dir, {
            path: dir,
            type: "tree",
            mode: "040000",
            sha: "",
          });
        }
        entries.set(p, {
          path: p,
          type: "blob",
          mode: "100644",
          sha: blobSha(content),
        });
      }
      const tree = [...entries.values()].sort((a, b) =>
        a.path < b.path ? -1 : 1,
      );
      return {
        status: 200,
        json: {
          sha,
          tree,
          truncated: recursive && state.truncateTrees,
        },
      };
    }
    if (method === "GET" && rest === "/commits") {
      let sha = resolveRef(repo, q.get("sha") ?? repo.defaultBranch);
      if (!sha) return NOT_FOUND;
      const filePath = q.get("path");
      const list: unknown[] = [];
      // First-parent history, keeping commits that changed the path when one is given.
      while (sha) {
        const commit = commitOf(sha);
        const parent = commit.parents[0]
          ? commitOf(commit.parents[0])
          : undefined;
        if (
          !filePath ||
          commit.tree.get(filePath) !== parent?.tree.get(filePath)
        ) {
          list.push({
            sha: commit.sha,
            commit: {
              message: commit.message,
              author: { name: "Fake", date: commit.date },
              committer: { name: "Fake", date: commit.date },
            },
          });
        }
        sha = commit.parents[0];
      }
      return paged(url, list);
    }
    if (method === "GET" && rest === "/branches") {
      const list = [...repo.branches]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, sha]) => ({ name, commit: { sha }, protected: false }));
      return paged(url, list);
    }
    if (method === "GET" && rest === "/labels") {
      return paged(
        url,
        [...repo.labels.keys()].map((name) => labelJson(repo, name)),
      );
    }
    // GitHub serves pull requests on the issues route too, marked pull_request.
    if (method === "GET" && (m = /^\/issues\/(\d+)\/events$/.exec(rest))) {
      const pull = pullOf(m[1]);
      if (!pull) return NOT_FOUND;
      return paged(
        url,
        pull.labelEvents.map(({ event, name, actor }) => ({
          event,
          label: labelJson(repo, name),
          actor: userJson(actor, "User"),
        })),
      );
    }
    if (method === "GET" && (m = /^\/issues\/(\d+)$/.exec(rest))) {
      const pull = pullOf(m[1]);
      if (pull)
        return {
          status: 200,
          json: {
            title: pull.title,
            body: pull.body || null,
            pull_request: {},
          },
        };
      const issue = state.issues.get(`${repo.id}:${m[1]}`);
      return issue
        ? {
            status: 200,
            json: { title: issue.title, body: issue.body || null },
          }
        : NOT_FOUND;
    }
    // Repo-wide conversation comments, as GitHub's polling clients read them.
    // since filters on updated_at; sort and direction follow the GitHub API.
    if (method === "GET" && rest === "/issues/comments") {
      const since = q.get("since");
      const list = state.comments
        .filter((c) => c.repoId === repo.id && (!since || c.updatedAt >= since))
        .sort((a, b) =>
          q.get("direction") === "desc"
            ? b.createdAt.localeCompare(a.createdAt) || b.id - a.id
            : a.createdAt.localeCompare(b.createdAt) || a.id - b.id,
        );
      return paged(
        url,
        list.map((c) => ({
          ...commentJson(c, repo),
          issue_url: `${apiUrl()}/repos/${fullName(repo)}/issues/${c.pr}`,
        })),
      );
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest))) {
      const pull = pullOf(m[1]);
      if (!pull) return NOT_FOUND;
      if (method === "GET") {
        const list = state.comments.filter(
          (c) => c.repoId === repo.id && c.pr === pull.number,
        );
        return paged(
          url,
          list.map((c) => commentJson(c, repo)),
        );
      }
      if (method === "POST") {
        const text = parseJson(body).body;
        if (typeof text !== "string" || !text)
          return validationFailed("body is missing");
        const comment = addComment(pull, botLogin, "Bot", text);
        emitLater(repo, "issue_comment", commentPayload(pull, comment));
        return { status: 201, json: commentJson(comment, repo) };
      }
    }
    if (method === "PATCH" && (m = /^\/issues\/comments\/(\d+)$/.exec(rest))) {
      const comment = state.comments.find(
        (c) => c.id === Number(m![1]) && c.repoId === repo.id,
      );
      if (!comment) return NOT_FOUND;
      if (comment.author !== botLogin)
        return {
          status: 403,
          json: { message: "Resource not accessible by integration" },
        };
      const text = parseJson(body).body;
      if (typeof text !== "string" || !text)
        return validationFailed("body is missing");
      comment.body = text;
      comment.updatedAt = now();
      return { status: 200, json: commentJson(comment, repo) };
    }
    if (
      method === "GET" &&
      (m = /^\/collaborators\/([^/]+)\/permission$/.exec(rest))
    ) {
      const user = decodeURIComponent(m[1]);
      const level = repo.permissions.get(user);
      if (!level) return NOT_FOUND;
      const permission =
        level === "maintain" ? "write" : level === "triage" ? "read" : level;
      return {
        status: 200,
        json: { permission, role_name: level, user: userJson(user, "User") },
      };
    }
    return NOT_FOUND;
  }

  function validationFailed(message: string): Reply {
    return {
      status: 422,
      json: {
        message: "Validation Failed",
        errors: [{ code: "custom", message }],
      },
    };
  }

  function createReviewComment(
    pull: FakePull,
    input: Record<string, unknown>,
    author: string,
  ): Reply {
    const { body, commit_id: commitId, path, line } = input;
    const side = typeof input.side === "string" ? input.side : "RIGHT";
    if (
      typeof body !== "string" ||
      typeof commitId !== "string" ||
      typeof path !== "string" ||
      typeof line !== "number"
    ) {
      return validationFailed("body, commit_id, path and line are required");
    }
    if (
      !state.commits.has(commitId) ||
      !ancestors(pull.headSha).has(commitId)
    ) {
      return validationFailed("commit_id is not part of the pull request");
    }
    const file = pullDiff(pull, commitId).find((f) => f.filename === path);
    if (
      side !== "RIGHT" ||
      !file?.patch ||
      !rightSideLines(file.patch).has(line)
    ) {
      return validationFailed(
        "pull_request_review_thread.line could not be resolved",
      );
    }
    const comment: FakeReviewComment = {
      id: nextId(),
      repoId: pull.repo.id,
      pr: pull.number,
      body,
      author,
      path,
      line,
      side,
      commitId,
      createdAt: now(),
    };
    state.reviewComments.push(comment);
    return { status: 201, json: reviewCommentJson(comment) };
  }

  function addComment(
    pull: FakePull,
    author: string,
    authorType: "User" | "Bot",
    body: string,
  ) {
    const comment: FakeComment = {
      id: nextId(),
      repoId: pull.repo.id,
      pr: pull.number,
      body,
      author,
      authorType,
      createdAt: now(),
      updatedAt: now(),
    };
    state.comments.push(comment);
    return comment;
  }

  // ---------- Server ----------

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent)
        res.writeHead(500, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          message: error instanceof Error ? error.message : "Internal error",
        }),
      );
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, "127.0.0.1", resolve),
  );
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  function touch(pull: FakePull) {
    pull.updatedAt = now();
  }

  // ---------- Controls ----------

  const controls = {
    // Creates an App directly, skipping the manifest web flow.
    createApp(
      input: {
        name?: string;
        hookUrl?: string;
        setupUrl?: string;
        owner?: string;
      } = {},
    ) {
      const app = registerApp(
        {
          name: input.name ?? "DiffBadger",
          hook_attributes: input.hookUrl
            ? { url: input.hookUrl, active: true }
            : undefined,
          setup_url: input.setupUrl,
        },
        input.owner,
      );
      return {
        app,
        appId: String(app.id),
        slug: app.slug,
        privateKey: app.privateKey,
        webhookSecret: app.webhookSecret,
      };
    },

    // Installs the App on every account owning a repository, or just on account.
    installApp(app: FakeApp, account?: string) {
      return install(app, account).map((r) => r.installation);
    },

    createRepo(input: {
      owner: string;
      name: string;
      defaultBranch?: string;
      files?: Record<string, string>;
      labels?: { name: string; color?: string; description?: string }[];
    }): FakeRepo {
      const repo: FakeRepo = {
        id: 500_000 + nextId(),
        owner: input.owner,
        name: input.name,
        formerNames: [],
        defaultBranch: input.defaultBranch ?? "main",
        branches: new Map(),
        labels: new Map(),
        permissions: new Map([[input.owner, "admin"]]),
        nextNumber: 1,
      };
      for (const label of input.labels ?? []) {
        repo.labels.set(label.name, {
          name: label.name,
          color: (label.color ?? "ededed").replace(/^#/, ""),
          description: label.description ?? "",
        });
      }
      state.repos.set(repo.id, repo);
      repo.branches.set(
        repo.defaultBranch,
        newCommit(
          repo,
          [],
          new Map(Object.entries(input.files ?? {})),
          "Initial commit",
        ),
      );
      return repo;
    },

    renameRepo(repo: FakeRepo, name: string) {
      repo.formerNames.push(fullName(repo));
      repo.name = name;
    },

    // An issue a pull request can refer to as #number.
    addIssue(
      repo: FakeRepo,
      input: { number: number; title: string; body?: string },
    ) {
      if (state.pulls.some((p) => p.repo === repo && p.number === input.number))
        throw new Error(`#${input.number} is a pull request`);
      state.issues.set(`${repo.id}:${input.number}`, {
        title: input.title,
        body: input.body ?? "",
      });
    },

    setPermission(repo: FakeRepo, user: string, level: PermissionLevel | null) {
      if (level) repo.permissions.set(user, level);
      else repo.permissions.delete(user);
    },

    // Commits one file change on a branch; content null deletes it. Returns the new SHA.
    setFile(
      repo: FakeRepo,
      branch: string,
      path: string,
      content: string | null,
    ) {
      return commitOnBranch(repo, branch, {
        files: { [path]: content },
        message: `Update ${path}`,
      });
    },

    createBranch(repo: FakeRepo, name: string, from?: string) {
      const sha = resolveRef(repo, from ?? repo.defaultBranch);
      if (!sha) throw new Error(`No ref ${from}`);
      repo.branches.set(name, sha);
      return sha;
    },

    async openPull(input: {
      repo: FakeRepo;
      title: string;
      body?: string;
      author: string;
      authorType?: "User" | "Bot";
      head: string;
      base?: string;
      draft?: boolean;
      labels?: string[];
      files?: Files;
      renames?: Record<string, string>;
      createdAt?: string;
    }): Promise<FakePull> {
      const { repo } = input;
      const base = input.base ?? repo.defaultBranch;
      const baseSha = repo.branches.get(base);
      if (!baseSha) throw new Error(`No branch ${base}`);
      if (!repo.branches.has(input.head))
        repo.branches.set(input.head, baseSha);
      if (input.files || input.renames) {
        commitOnBranch(repo, input.head, {
          files: input.files,
          renames: input.renames,
          message: input.title,
        });
      }
      for (const name of input.labels ?? []) {
        if (!repo.labels.has(name))
          repo.labels.set(name, { name, color: "ededed", description: "" });
      }
      const createdAt = input.createdAt ?? now();
      const pull: FakePull = {
        repo,
        number: repo.nextNumber++,
        title: input.title,
        body: input.body ?? "",
        author: input.author,
        authorType: input.authorType ?? "User",
        head: input.head,
        base,
        draft: input.draft ?? false,
        state: "open",
        labels: [...(input.labels ?? [])],
        labelEvents: (input.labels ?? []).map((name) => ({
          event: "labeled",
          name,
          actor: input.author,
        })),
        headSha: repo.branches.get(input.head) as string,
        baseSha,
        createdAt,
        updatedAt: createdAt,
      };
      state.pulls.push(pull);
      await pullEvent(pull, "opened");
      return pull;
    },

    // Adds a commit to the pull request's head branch. force rewrites history so the
    // previous head is no longer an ancestor of the new one. Returns the new head SHA.
    async push(
      pull: FakePull,
      change: {
        files?: Files;
        renames?: Record<string, string>;
        force?: boolean;
        message?: string;
      },
    ) {
      const before = pull.headSha;
      const baseTip = pull.repo.branches.get(pull.base) as string;
      const parent = change.force
        ? (mergeBase(before, baseTip) ?? baseTip)
        : undefined;
      const after = commitOnBranch(pull.repo, pull.head, { ...change, parent });
      pull.headSha = after;
      pull.baseSha = baseTip;
      touch(pull);
      await pullEvent(pull, "synchronize", {
        before,
        after,
        forced: change.force === true,
      });
      return after;
    },

    // "Update branch": merges the target branch into the head with a merge
    // commit, bringing in what changed there since the merge base.
    async updateBranch(pull: FakePull) {
      const before = pull.headSha;
      const baseTip = pull.repo.branches.get(pull.base) as string;
      const common = mergeBase(before, baseTip) ?? baseTip;
      const tree = new Map(commitOf(before).tree);
      for (const change of diffTrees(
        commitOf(common).tree,
        commitOf(baseTip).tree,
      )) {
        if (change.previous_filename) tree.delete(change.previous_filename);
        const content = commitOf(baseTip).tree.get(change.filename);
        if (content === undefined) tree.delete(change.filename);
        else tree.set(change.filename, content);
      }
      const after = newCommit(
        pull.repo,
        [before, baseTip],
        tree,
        `Merge ${pull.base} into ${pull.head}`,
      );
      pull.repo.branches.set(pull.head, after);
      pull.headSha = after;
      pull.baseSha = baseTip;
      touch(pull);
      await pullEvent(pull, "synchronize", { before, after, forced: false });
      return after;
    },

    async setDraft(pull: FakePull) {
      pull.draft = true;
      touch(pull);
      await pullEvent(pull, "converted_to_draft");
    },

    async markReady(pull: FakePull) {
      pull.draft = false;
      touch(pull);
      await pullEvent(pull, "ready_for_review");
    },

    async addLabel(pull: FakePull, name: string, actor = pull.author) {
      if (!pull.repo.labels.has(name))
        pull.repo.labels.set(name, { name, color: "ededed", description: "" });
      if (pull.labels.includes(name)) return;
      pull.labels.push(name);
      pull.labelEvents.push({ event: "labeled", name, actor });
      touch(pull);
      await pullEvent(
        pull,
        "labeled",
        { label: labelJson(pull.repo, name) },
        actor,
      );
    },

    async removeLabel(pull: FakePull, name: string) {
      pull.labelEvents.push({ event: "unlabeled", name, actor: pull.author });
      pull.labels = pull.labels.filter((l) => l !== name);
      touch(pull);
      await pullEvent(pull, "unlabeled", { label: labelJson(pull.repo, name) });
    },

    async editPull(pull: FakePull, change: { title?: string; body?: string }) {
      const changes: Record<string, { from: string }> = {};
      if (change.title !== undefined) {
        changes.title = { from: pull.title };
        pull.title = change.title;
      }
      if (change.body !== undefined) {
        changes.body = { from: pull.body };
        pull.body = change.body;
      }
      touch(pull);
      await pullEvent(pull, "edited", { changes });
    },

    async closePull(pull: FakePull) {
      pull.state = "closed";
      touch(pull);
      await pullEvent(pull, "closed");
    },

    async reopenPull(pull: FakePull) {
      pull.state = "open";
      touch(pull);
      await pullEvent(pull, "reopened");
    },

    // A person (or bot) comments on the pull request conversation.
    async comment(
      pull: FakePull,
      author: string,
      body: string,
      authorType: "User" | "Bot" = "User",
    ) {
      const comment = addComment(pull, author, authorType, body);
      await emit(pull.repo, "issue_comment", commentPayload(pull, comment));
      return comment;
    },

    async replyToReview(
      pull: FakePull,
      parent: FakeReviewComment,
      author: string,
      body: string,
    ) {
      const reply = {
        ...parent,
        id: nextId(),
        parentId: parent.id,
        author,
        body,
        createdAt: now(),
      };
      state.reviewComments.push(reply);
      await emit(pull.repo, "pull_request_review_comment", {
        action: "created",
        pull_request: pullJson(pull),
        comment: reviewCommentJson(reply),
        sender: userJson(author, author.endsWith("[bot]") ? "Bot" : "User"),
      });
      return reply;
    },

    // Sends a ping to every App with a hook URL, as GitHub does after App creation.
    async ping() {
      await emit(null, "ping", {
        zen: "Keep it logically awesome.",
        hook_id: 1,
      });
    },

    // null restores real sending; a number records deliveries with that status (0 = no connection).
    failDeliveries(statusCode: number | null) {
      state.failDeliveriesWith = statusCode;
    },

    revokeTokens() {
      state.tokens.clear();
    },

    setTokenTtl(ms: number) {
      state.tokenTtlMs = ms;
    },

    // The next times requests whose path contains path fail with status,
    // optionally with response headers and a message such as GitHub's rate
    // limit replies carry.
    failNext(
      path: string,
      status: number,
      times = 1,
      reply: { headers?: Record<string, string>; message?: string } = {},
    ) {
      state.failures.push({ path, status, times, ...reply });
    },

    truncateTrees(on: boolean) {
      state.truncateTrees = on;
    },

    setMaxPerPage(n: number) {
      state.maxPerPage = n;
    },

    // Waits for webhooks the fake sends in the background (bot comment events).
    async settle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },

    commentsOn(pull: FakePull) {
      return state.comments.filter(
        (c) => c.repoId === pull.repo.id && c.pr === pull.number,
      );
    },

    reviewCommentsOn(pull: FakePull) {
      return state.reviewComments.filter(
        (c) => c.repoId === pull.repo.id && c.pr === pull.number,
      );
    },

    deliveriesFor(repo: FakeRepo) {
      return state.deliveries.filter((d) => d.repositoryId === repo.id);
    },
  };

  return {
    apiUrl: apiUrl(),
    webUrl: webUrl(),
    state,
    ...controls,
    async close() {
      await controls.settle();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type FakeGitHub = Awaited<ReturnType<typeof startFakeGitHub>>;
