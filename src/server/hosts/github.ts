// GitHub App host adapter. The App authenticates with a short-lived RS256 JWT,
// and each installation with an access token cached until shortly before it expires.
import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import type { RepoFile } from "../../shared/types.ts";
import {
  SUMMARY_MARKER,
  type ChangedFile,
  type Changes,
  type HookStatus,
  type HostClient,
  type HostEvent,
  type PathList,
  type PolledComment,
  type PublishResult,
  type PullFacts,
  type RepoRef,
} from "./types.ts";
import {
  HostError,
  countFolders,
  countRecentAuthors,
  header,
  withSummaryMarker,
  ownLines,
} from "./shared.ts";

export type GitHubAppConfig = {
  connectionId: string;
  appId: string;
  slug: string;
  privateKey: string; // PEM
  apiUrl?: string;
};

const DEFAULT_API_URL = "https://api.github.com";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const MAX_PAGES = 100;
// The compare endpoint lists at most 300 files and 250 commits; longer lists
// may be cut short.
const COMPARE_FILE_LIMIT = 300;
const COMPARE_COMMIT_LIMIT = 250;
// The pull request files endpoint stops at 3000 files.
const PULL_FILE_LIMIT = 3000;
// App deliveries are listed app-wide, newest first; read this many pages of
// 100 looking for the repository's newest one.
const DELIVERY_PAGES = 5;
const WRITE_ROLES = new Set(["admin", "maintain", "write"]);
const FINDING_MARKER = /<!-- diffbadger:finding (.+?) -->/;

// Response shapes, reduced to the fields this adapter reads.
type GhUser = { login: string; type?: string };
type GhRepo = {
  id: number;
  name: string;
  full_name: string;
  default_branch: string;
  owner: GhUser;
};
type GhInstallation = { id: number; suspended_at?: string | null };
type GhPull = {
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft?: boolean;
  html_url: string;
  user: GhUser | null;
  labels: { name: string }[];
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  created_at: string;
};
type GhFile = {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
};
type GhCompare = {
  status: string;
  files?: GhFile[];
  commits?: { parents?: unknown[] }[];
};
type GhContent = {
  type: string;
  encoding?: string;
  content?: string;
  sha: string;
};
type GhCommit = { commit: { committer?: { date?: string } | null } };
type GhTree = { tree: { path: string; type: string }[]; truncated?: boolean };
type GhLabel = { name: string; color?: string; description?: string | null };
type GhIssueEvent = {
  event: string;
  label?: { name: string };
  actor: GhUser | null;
};
type GhComment = {
  id: number;
  body?: string;
  user: GhUser | null;
  created_at?: string;
  issue_url?: string;
  pull_request_url?: string;
  in_reply_to_id?: number;
};
type GhDelivery = {
  id: number;
  delivered_at: string;
  status_code?: number;
  repository_id?: number | null;
};
type GhPermission = { permission?: string; role_name?: string };
type GhToken = { token: string; expires_at: string };
type GhConversion = {
  id: number;
  slug: string;
  pem: string;
  webhook_secret: string | null;
  client_id: string;
  html_url: string;
  owner: GhUser;
};

type Auth =
  | { kind: "app" }
  | {
      kind: "installation";
      installationId: string;
      beforeComment?: () => void;
    };
type GhReply<T> = { status: number; headers: Headers; data: T };

function trimSlash(url: string) {
  return url.replace(/\/+$/, "");
}

function base64url(input: string | Buffer) {
  return Buffer.from(input).toString("base64url");
}

function signAppJwt(appId: string, privateKey: string): string {
  // iat is backdated to absorb clock drift; GitHub rejects exp more than 10 minutes out.
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  let signature: Buffer;
  try {
    signature = signer.sign(privateKey);
  } catch {
    throw new HostError(0, "The GitHub App private key could not be read");
  }
  return `${header}.${payload}.${base64url(signature)}`;
}

function pathOf(target: string) {
  return target.startsWith("http")
    ? new URL(target).pathname
    : target.split("?")[0];
}

function failure(
  status: number,
  method: string,
  target: string,
  headers: Headers,
  data?: unknown,
): HostError {
  const path = pathOf(target);
  if (status === 401) {
    return new HostError(
      401,
      "GitHub access was lost: the app credentials or installation token were rejected",
    );
  }
  // Rate limits come back as 403 or 429. They are reported as 429 so the job
  // is retried later instead of failing as a missing permission.
  if (status === 403 || status === 429) {
    if (headers.get("x-ratelimit-remaining") === "0")
      return new HostError(429, "GitHub rate limit reached; try again later");
    const message = (data as { message?: unknown } | undefined)?.message;
    if (
      headers.has("retry-after") ||
      (typeof message === "string" && /secondary rate limit/i.test(message))
    )
      return new HostError(
        429,
        "GitHub secondary rate limit reached; try again later",
      );
  }
  if (status === 429)
    return new HostError(429, "GitHub rate limit reached; try again later");
  if (status === 403) {
    return new HostError(
      403,
      `GitHub denied ${method} ${path}: a permission is missing or access was lost`,
    );
  }
  if (status === 404)
    return new HostError(
      404,
      `GitHub could not find ${path}, or the app lost access to it`,
    );
  return new HostError(
    status,
    `GitHub returned ${status} for ${method} ${path}`,
  );
}

async function call<T>(
  apiUrl: string,
  method: string,
  target: string,
  token: string | undefined,
  body?: unknown,
): Promise<GhReply<T>> {
  const url = target.startsWith("http") ? target : apiUrl + target;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "diffbadger",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new HostError(0, `Could not reach GitHub at ${new URL(url).origin}`);
  }
  const text = await res.text();
  let data: unknown;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  return { status: res.status, headers: res.headers, data: data as T };
}

function withPerPage(target: string, perPage = 100) {
  return `${target}${target.includes("?") ? "&" : "?"}per_page=${perPage}`;
}

function nextLink(link: string | null): string | undefined {
  if (!link) return undefined;
  return /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];
}

function encodePath(path: string) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function toPull(p: GhPull): PullFacts {
  return {
    number: p.number,
    title: p.title,
    body: p.body ?? "",
    author: p.user?.login ?? "",
    authorIsBot: p.user?.type === "Bot",
    draft: p.draft === true,
    state: p.state === "open" ? "open" : "closed",
    labels: p.labels.map((label) => label.name),
    targetBranch: p.base.ref,
    sourceBranch: p.head.ref,
    headSha: p.head.sha,
    baseSha: p.base.sha,
    url: p.html_url,
  };
}

function toChangedFile(f: GhFile): ChangedFile {
  const status =
    f.status === "added" || f.status === "removed" || f.status === "renamed"
      ? f.status
      : "modified";
  const file: ChangedFile = {
    path: f.filename,
    status,
    additions: f.additions,
    deletions: f.deletions,
  };
  if (f.previous_filename) file.previousPath = f.previous_filename;
  if (f.patch !== undefined) file.patch = f.patch;
  // GitHub omits the patch for binary files and for diffs too large to show.
  // Only a patchless file with no counted lines is taken to be binary.
  else if (
    f.additions + f.deletions === 0 &&
    status !== "removed" &&
    status !== "renamed"
  )
    file.binary = true;
  return file;
}

export function createGitHubClient(config: GitHubAppConfig): HostClient {
  const apiUrl = trimSlash(config.apiUrl ?? DEFAULT_API_URL);
  const botLogin = `${config.slug}[bot]`;
  const tokens = new Map<string, { token: string; expiresAt: number }>();
  const pendingTokens = new Map<string, Promise<string>>();

  async function issueToken(installationId: string): Promise<string> {
    const target = `/app/installations/${encodeURIComponent(installationId)}/access_tokens`;
    const reply = await call<GhToken>(
      apiUrl,
      "POST",
      target,
      signAppJwt(config.appId, config.privateKey),
    );
    if (reply.status === 404) {
      throw new HostError(
        404,
        "The GitHub App installation was removed, so access was lost",
      );
    }
    if (reply.status !== 201 && reply.status !== 200)
      throw failure(reply.status, "POST", target, reply.headers, reply.data);
    tokens.set(installationId, {
      token: reply.data.token,
      expiresAt: Date.parse(reply.data.expires_at),
    });
    return reply.data.token;
  }

  async function installationToken(installationId: string): Promise<string> {
    const cached = tokens.get(installationId);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now())
      return cached.token;
    // Concurrent callers share one token request.
    let pending = pendingTokens.get(installationId);
    if (!pending) {
      pending = issueToken(installationId).finally(() =>
        pendingTokens.delete(installationId),
      );
      pendingTokens.set(installationId, pending);
    }
    return pending;
  }

  async function tokenFor(auth: Auth): Promise<string> {
    if (auth.kind === "app") return signAppJwt(config.appId, config.privateKey);
    return installationToken(auth.installationId);
  }

  async function request<T>(
    method: string,
    target: string,
    auth: Auth,
    options: { body?: unknown; allow?: number[] } = {},
  ): Promise<GhReply<T>> {
    async function send() {
      const token = await tokenFor(auth);
      if (method !== "GET" && auth.kind === "installation")
        auth.beforeComment?.();
      return call<T>(apiUrl, method, target, token, options.body);
    }
    let reply = await send();
    if (reply.status === 401 && auth.kind === "installation") {
      // A cached token can be revoked early; fetch a new one and try once more.
      tokens.delete(auth.installationId);
      reply = await send();
    }
    if (
      (reply.status >= 200 && reply.status < 300) ||
      options.allow?.includes(reply.status)
    )
      return reply;
    throw failure(reply.status, method, target, reply.headers, reply.data);
  }

  async function paginate<T>(
    target: string,
    auth: Auth,
    options: { pick?: (data: unknown) => T[]; requireComplete?: boolean } = {},
  ): Promise<T[]> {
    const items: T[] = [];
    let next: string | undefined = withPerPage(target);
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const reply: GhReply<unknown> = await request<unknown>("GET", next, auth);
      items.push(
        ...(options.pick ? options.pick(reply.data) : (reply.data as T[])),
      );
      next = nextLink(reply.headers.get("link"));
      // The token goes with each page request, so only to the API itself.
      if (next && new URL(next).origin !== new URL(apiUrl).origin)
        throw new HostError(0, "GitHub sent a next page on another host");
    }
    if (next && options.requireComplete)
      throw new HostError(
        422,
        "GitHub returned too many events to verify label approval",
      );
    return items;
  }

  function locate(repo: RepoRef): {
    path: string;
    auth: Auth;
    installationId: string;
  } {
    const { owner, repo: name, installationId } = repo.extra;
    if (!owner || !name || !installationId) {
      throw new HostError(
        0,
        `Repository ${repo.name} is missing its GitHub installation details`,
      );
    }
    return {
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      auth: {
        kind: "installation",
        installationId,
        beforeComment: repo.beforeComment,
      },
      installationId,
    };
  }

  function toRepoRef(r: GhRepo, installationId: string): RepoRef {
    return {
      connectionId: config.connectionId,
      externalId: String(r.id),
      name: r.full_name,
      defaultBranch: r.default_branch,
      extra: { installationId, owner: r.owner.login, repo: r.name },
    };
  }

  async function fullChanges(
    path: string,
    auth: Auth,
    number: number,
  ): Promise<{ files: ChangedFile[]; truncated: boolean }> {
    const files = await paginate<GhFile>(`${path}/pulls/${number}/files`, auth);
    return {
      files: files.map(toChangedFile),
      truncated: files.length >= PULL_FILE_LIMIT,
    };
  }

  // Changes from fullChanges as a Changes result, with truncated only when set.
  function asChanges(
    full: { files: ChangedFile[]; truncated: boolean },
    forcePushed: boolean,
  ): Changes {
    return {
      files: full.files,
      incremental: false,
      forcePushed,
      ...(full.truncated ? { truncated: true } : {}),
    };
  }

  async function tree(repo: RepoRef, ref: string): Promise<PathList> {
    const { path, auth } = locate(repo);
    const reply = await request<GhTree>(
      "GET",
      `${path}/git/trees/${encodePath(ref)}?recursive=1`,
      auth,
    );
    const paths: PathList = reply.data.tree
      .filter((entry) => entry.type === "blob")
      .map((entry) => entry.path);
    if (reply.data.truncated) paths.truncated = true;
    return paths;
  }

  async function newestDelivery(
    repo: RepoRef,
  ): Promise<GhDelivery | undefined> {
    let next: string | undefined = withPerPage("/app/hook/deliveries");
    for (let page = 0; next && page < DELIVERY_PAGES; page++) {
      const reply: GhReply<GhDelivery[]> = await request<GhDelivery[]>(
        "GET",
        next,
        { kind: "app" },
      );
      const mine = reply.data.filter(
        (d) => String(d.repository_id ?? "") === repo.externalId,
      );
      if (mine.length) {
        mine.sort(
          (a, b) =>
            Date.parse(b.delivered_at) - Date.parse(a.delivered_at) ||
            b.id - a.id,
        );
        return mine[0];
      }
      next = nextLink(reply.headers.get("link"));
      if (next && new URL(next).origin !== new URL(apiUrl).origin)
        throw new HostError(0, "GitHub sent a next page on another host");
    }
    return undefined;
  }

  async function findSummary(
    path: string,
    auth: Auth,
    number: number,
  ): Promise<number | undefined> {
    const comments = await paginate<GhComment>(
      `${path}/issues/${number}/comments`,
      auth,
    );
    return comments.find(
      (c) => c.user?.login === botLogin && c.body?.includes(SUMMARY_MARKER),
    )?.id;
  }

  async function findingThreads(repo: RepoRef, pr: number) {
    const { path, auth } = locate(repo);
    const comments = await paginate<GhComment>(
      `${path}/pulls/${pr}/comments`,
      auth,
    );
    const result: Record<string, string> = {};
    for (const comment of comments) {
      if (comment.user?.login !== botLogin || comment.in_reply_to_id) continue;
      const key = FINDING_MARKER.exec(comment.body ?? "")?.[1];
      if (key) result[comment.id] = key;
    }
    return result;
  }

  return {
    host: "GitHub",
    findingThreads,

    async listRepos() {
      const installations = await paginate<GhInstallation>(
        "/app/installations",
        { kind: "app" },
      );
      const repos: RepoRef[] = [];
      for (const installation of installations) {
        if (installation.suspended_at) continue;
        const installationId = String(installation.id);
        const list = await paginate<GhRepo>(
          "/installation/repositories",
          { kind: "installation", installationId },
          { pick: (data) => (data as { repositories: GhRepo[] }).repositories },
        );
        repos.push(...list.map((r) => toRepoRef(r, installationId)));
      }
      return repos.sort((a, b) => a.name.localeCompare(b.name));
    },

    async listOpenPulls(repo) {
      const { path, auth } = locate(repo);
      const pulls = await paginate<GhPull>(`${path}/pulls?state=open`, auth);
      return pulls.map(toPull);
    },

    async linkedItems(repo, pull) {
      const { path, auth } = locate(repo);
      const refs = new Set(
        Array.from(
          (pull.title + "\n" + pull.body).matchAll(
            /(?:^|[\s(])#([1-9]\d{0,9})\b/g,
          ),
          (m) => m[1],
        ),
      );
      const items: string[] = [];
      for (const id of [...refs].slice(0, 3)) {
        const { status, data } = await request<{
          title: string;
          body?: string;
          pull_request?: unknown;
        }>("GET", path + "/issues/" + id, auth, { allow: [404] });
        // A number that is not an issue here is just text.
        if (status === 200 && !data.pull_request)
          items.push(
            ("#" + id + " " + data.title + "\n" + (data.body ?? "")).slice(
              0,
              2500,
            ),
          );
      }
      return items;
    },
    async getPull(repo, number) {
      const { path, auth } = locate(repo);
      const reply = await request<GhPull>(
        "GET",
        `${path}/pulls/${number}`,
        auth,
      );
      return toPull(reply.data);
    },

    async labelActor(repo, number, label) {
      const { path, auth } = locate(repo);
      // Polling sees only the current labels. Webhook senders on later pushes
      // can also differ from the person who approved the review.
      const events = await paginate<GhIssueEvent>(
        `${path}/issues/${number}/events`,
        auth,
        { requireComplete: true },
      );
      const latest = events.findLast(
        (e) =>
          (e.event === "labeled" || e.event === "unlabeled") &&
          e.label?.name.toLowerCase() === label.toLowerCase(),
      );
      return latest?.event === "labeled" ? latest.actor?.login : undefined;
    },

    async listChanges(repo, pull, sinceSha): Promise<Changes> {
      const { path, auth } = locate(repo);
      if (!sinceSha)
        return asChanges(await fullChanges(path, auth, pull.number), false);
      const target = `${path}/compare/${encodeURIComponent(sinceSha)}...${encodeURIComponent(pull.headSha)}`;
      const reply = await request<GhCompare>("GET", target, auth, {
        allow: [404, 422],
      });
      // Diverged, behind or an unknown sinceSha: the old head left the branch history.
      if (
        reply.status !== 200 ||
        !["ahead", "identical"].includes(reply.data.status)
      )
        return asChanges(await fullChanges(path, auth, pull.number), true);
      if (reply.data.status === "identical")
        return { files: [], incremental: true, forcePushed: false };
      const files = (reply.data.files ?? []).map(toChangedFile);
      if (files.length >= COMPARE_FILE_LIMIT)
        return asChanges(await fullChanges(path, auth, pull.number), false);
      // A merge commit (from "Update branch") brings in target branch changes
      // the pull request does not make; keep only the pull request's files.
      const commits = reply.data.commits ?? [];
      const merged =
        commits.length >= COMPARE_COMMIT_LIMIT ||
        commits.some((c) => (c.parents?.length ?? 0) > 1);
      if (!merged) return { files, incremental: true, forcePushed: false };
      const full = await fullChanges(path, auth, pull.number);
      return {
        files: ownLines(files, full.files),
        incremental: true,
        forcePushed: false,
        ...(full.truncated ? { truncated: true } : {}),
      };
    },

    async readFile(repo, ref, filePath, options): Promise<RepoFile | null> {
      const { path, auth } = locate(repo);
      const query = `?ref=${encodeURIComponent(ref)}`;
      const reply = await request<GhContent | GhContent[]>(
        "GET",
        `${path}/contents/${encodePath(filePath)}${query}`,
        auth,
        {
          allow: [404],
        },
      );
      if (
        reply.status === 404 ||
        Array.isArray(reply.data) ||
        reply.data.type !== "file"
      )
        return null;
      if (
        reply.data.encoding !== "base64" ||
        reply.data.content === undefined
      ) {
        throw new HostError(
          413,
          `${filePath} is too large to read through the GitHub API`,
        );
      }
      const file: RepoFile = {
        content: Buffer.from(reply.data.content, "base64").toString("utf8"),
        sha: reply.data.sha,
      };
      if (!options?.withUpdatedAt) return file;
      const history = await request<GhCommit[]>(
        "GET",
        `${path}/commits?path=${encodeURIComponent(filePath)}&sha=${encodeURIComponent(ref)}&per_page=1`,
        auth,
      );
      const updatedAt = history.data[0]?.commit.committer?.date;
      if (updatedAt) file.updatedAt = updatedAt;
      return file;
    },

    async findFiles(repo, ref, names) {
      const wanted = new Set(names);
      const paths = await tree(repo, ref);
      return paths
        .filter((p) => wanted.has(p.slice(p.lastIndexOf("/") + 1)))
        .sort();
    },

    async listFiles(repo, ref) {
      return (await tree(repo, ref)).sort();
    },

    async listBranches(repo) {
      const { path, auth } = locate(repo);
      const branches = await paginate<{ name: string }>(
        `${path}/branches`,
        auth,
      );
      return branches.map((b) => b.name);
    },

    async listLabels(repo) {
      const { path, auth } = locate(repo);
      const labels = await paginate<GhLabel>(`${path}/labels`, auth);
      return labels.map((label) => {
        const item: { name: string; color?: string; description?: string } = {
          name: label.name,
        };
        if (label.color) item.color = `#${label.color}`;
        if (label.description) item.description = label.description;
        return item;
      });
    },

    async recentAuthors(repo) {
      const { path, auth } = locate(repo);
      const reply = await request<GhPull[]>(
        "GET",
        `${path}/pulls?state=all&sort=created&direction=desc&per_page=100`,
        auth,
      );
      return countRecentAuthors(
        reply.data.map((pull) => ({
          name: pull.user?.login ?? "",
          bot: pull.user?.type === "Bot",
          createdAt: pull.created_at,
        })),
      );
    },

    async listFolders(repo) {
      return countFolders(await tree(repo, repo.defaultBranch));
    },

    async publish(repo, pull, review, prior): Promise<PublishResult> {
      const { path, auth } = locate(repo);
      const body = withSummaryMarker(review.summary);

      let summaryId: number | undefined = prior.summaryCommentId
        ? Number(prior.summaryCommentId)
        : undefined;
      if (summaryId !== undefined) {
        const edited = await request(
          "PATCH",
          `${path}/issues/comments/${summaryId}`,
          auth,
          {
            body: { body },
            allow: [404],
          },
        );
        // Someone deleted the stored comment; look for another one or post anew.
        if (edited.status === 404) summaryId = undefined;
      }
      if (summaryId === undefined) {
        summaryId = await findSummary(path, auth, pull.number);
        if (summaryId !== undefined) {
          await request("PATCH", `${path}/issues/comments/${summaryId}`, auth, {
            body: { body },
          });
        } else {
          const created = await request<GhComment>(
            "POST",
            `${path}/issues/${pull.number}/comments`,
            auth,
            {
              body: { body },
            },
          );
          summaryId = created.data.id;
        }
      }

      const posted = new Set(prior.inlineKeys);
      const inlineThreads = { ...prior.inlineThreads };
      const rejected: string[] = [];
      const pending = review.inline.filter((c) => !posted.has(c.key));
      if (pending.length || (!prior.inlineThreads && prior.inlineKeys.length)) {
        // Recover keys posted by a publish whose state was never saved.
        const recovered = await findingThreads(repo, pull.number);
        Object.assign(inlineThreads, recovered);
        for (const key of Object.values(recovered)) posted.add(key);
      }
      for (const comment of pending) {
        if (posted.has(comment.key)) continue;
        const reply = await request<GhComment>(
          "POST",
          `${path}/pulls/${pull.number}/comments`,
          auth,
          {
            body: {
              body: `${comment.body}\n\n<!-- diffbadger:finding ${comment.key} -->`,
              commit_id: pull.headSha,
              path: comment.path,
              line: comment.line,
              side: "RIGHT",
            },
            allow: [422],
          },
        );
        if (reply.status === 422) rejected.push(comment.key);
        else {
          posted.add(comment.key);
          inlineThreads[reply.data.id] = comment.key;
        }
      }

      const result: PublishResult = {
        summaryCommentId: String(summaryId),
        inlineKeys: [...posted],
        inlineThreads,
        rejected,
      };
      if (prior.summaryThreadId) result.summaryThreadId = prior.summaryThreadId;
      return result;
    },

    async reply(repo, pull, body) {
      const { path, auth } = locate(repo);
      await request("POST", `${path}/issues/${pull.number}/comments`, auth, {
        body: { body },
      });
    },

    async hasWriteAccess(repo, user) {
      const { path, auth } = locate(repo);
      const reply = await request<GhPermission>(
        "GET",
        `${path}/collaborators/${encodeURIComponent(user)}/permission`,
        auth,
        { allow: [404] },
      );
      if (reply.status === 404) return false;
      return (
        WRITE_ROLES.has(reply.data.role_name ?? "") ||
        WRITE_ROLES.has(reply.data.permission ?? "")
      );
    },

    async listComments(repo, since, prs) {
      const { path, auth } = locate(repo);
      const wanted = new Set(prs);
      // The two repository feeds have independent page limits. Resume at
      // the earlier cutoff so neither stream can skip the other's replies.
      const comments: PolledComment[] = [];
      let resumeAt: string | undefined;
      for (const feed of ["issues", "pulls"]) {
        const inline = feed === "pulls";
        let last = since;
        let next: string | undefined = withPerPage(
          `${path}/${feed}/comments?sort=created&direction=asc&since=${encodeURIComponent(since)}`,
        );
        for (let page = 0; next && page < MAX_PAGES; page++) {
          const reply: GhReply<GhComment[]> = await request<GhComment[]>(
            "GET",
            next,
            auth,
          );
          for (const c of reply.data) {
            if (c.created_at) last = c.created_at;
            if (inline && !c.in_reply_to_id) continue;
            const url = inline ? c.pull_request_url : c.issue_url;
            const pr = Number(
              /\/(?:issues|pulls)\/(\d+)$/.exec(url ?? "")?.[1],
            );
            if (!wanted.has(pr)) continue;
            comments.push({
              id: inline ? "review:" + c.id : String(c.id),
              ...(inline
                ? { threadId: String(c.in_reply_to_id), threadKind: "inline" }
                : {}),
              pr,
              actor: c.user?.login ?? "",
              actorIsBot: c.user?.type === "Bot",
              body: c.body ?? "",
              createdAt: c.created_at ?? since,
            });
          }
          next = nextLink(reply.headers.get("link"));
          if (next && new URL(next).origin !== new URL(apiUrl).origin)
            throw new HostError(0, "GitHub sent a next page on another host");
        }
        if (next && (!resumeAt || Date.parse(last) < Date.parse(resumeAt)))
          resumeAt = last;
      }
      comments.sort(
        (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
      );
      return resumeAt
        ? { comments, truncated: true, resumeAt }
        : { comments, truncated: false };
    },

    async ensureHook() {},

    async removeHook() {},

    async hookStatus(repo): Promise<HookStatus> {
      const newest = await newestDelivery(repo);
      if (!newest) return { status: "unknown" };
      const code = newest.status_code ?? 0;
      if (code >= 200 && code < 300)
        return { status: "ok", lastAt: newest.delivered_at };
      return {
        status: "failing",
        lastAt: newest.delivered_at,
        detail:
          code === 0
            ? "Last delivery could not connect"
            : `Last delivery returned ${code}`,
      };
    },

    async testHook(repo) {
      const newest = await newestDelivery(repo);
      if (!newest) {
        return {
          ok: false,
          detail:
            "No deliveries for this repository yet. Open or update a pull request to send one.",
        };
      }
      try {
        await request("POST", `/app/hook/deliveries/${newest.id}/attempts`, {
          kind: "app",
        });
      } catch (error) {
        if (error instanceof HostError)
          return { ok: false, detail: error.message };
        throw error;
      }
      return { ok: true, detail: "Test delivery sent" };
    },
  };
}

type PullAction = Extract<HostEvent, { kind: "pull" }>["action"];

const PULL_ACTIONS = new Map<string, PullAction>([
  ["opened", "opened"],
  ["reopened", "reopened"],
  ["synchronize", "pushed"],
  ["ready_for_review", "ready"],
  ["labeled", "labeled"],
  ["closed", "closed"],
]);

type WebhookPayload = {
  action?: string;
  number?: number;
  after?: string;
  label?: { name?: string };
  pull_request?: { number?: number };
  issue?: { number?: number; pull_request?: unknown };
  comment?: { body?: string; in_reply_to_id?: number; created_at?: string };
  repository?: { id?: number };
  sender?: { login?: string; type?: string };
};

// Verifies and reduces a GitHub App webhook. Throws HostError when the signature
// is missing or wrong; returns null for events the service does not act on.
export function parseGitHubWebhook(
  headers: Record<string, string | string[] | undefined>,
  rawBody: Buffer,
  secret: string,
  connectionId: string,
): HostEvent | null {
  const signature = header(headers, "x-hub-signature-256");
  if (!signature) throw new HostError(401, "Webhook signature is missing");
  const expected = Buffer.from(
    `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
  );
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new HostError(401, "Webhook signature does not match");
  }

  const event = header(headers, "x-github-event");
  const delivery = header(headers, "x-github-delivery");
  const deliveryId = delivery ? { deliveryId: delivery } : {};
  if (event === "ping") return { kind: "ping", connectionId, ...deliveryId };

  let payload: WebhookPayload;
  try {
    payload = JSON.parse(rawBody.toString("utf8")) as WebhookPayload;
  } catch {
    throw new HostError(400, "Webhook body is not JSON");
  }
  const repoId = payload.repository?.id;
  if (repoId === undefined) return null;
  const repoExternalId = String(repoId);
  const actor = payload.sender?.login ?? "";

  if (event === "pull_request") {
    const action = PULL_ACTIONS.get(payload.action ?? "");
    const pr = payload.number ?? payload.pull_request?.number;
    if (!action || pr === undefined) return null;
    const result: HostEvent = {
      kind: "pull",
      connectionId,
      repoExternalId,
      pr,
      action,
      actor,
      ...deliveryId,
    };
    if (action === "pushed" && payload.after) result.after = payload.after;
    if (action === "labeled" && payload.label?.name)
      result.label = payload.label.name;
    return result;
  }

  if (event === "pull_request_review_comment") {
    const pr = payload.pull_request?.number;
    const parent = payload.comment?.in_reply_to_id;
    if (payload.action !== "created" || !pr || !parent) return null;
    return {
      kind: "comment",
      connectionId,
      repoExternalId,
      pr,
      actor,
      actorIsBot: payload.sender?.type === "Bot",
      threadId: String(parent),
      threadKind: "inline",
      createdAt: payload.comment?.created_at,
      body: payload.comment?.body ?? "",
      ...deliveryId,
    };
  }

  if (event === "issue_comment") {
    const pr = payload.issue?.number;
    if (
      payload.action !== "created" ||
      !payload.issue?.pull_request ||
      pr === undefined
    )
      return null;
    return {
      kind: "comment",
      connectionId,
      repoExternalId,
      pr,
      actor,
      actorIsBot: payload.sender?.type === "Bot",
      body: payload.comment?.body ?? "",
      ...(payload.comment?.created_at
        ? { createdAt: payload.comment.created_at }
        : {}),
      ...deliveryId,
    };
  }

  return null;
}

// The App manifest DiffBadger submits to create its GitHub App.
// With webhooks off (polling mode, for a console that GitHub cannot reach) the
// App is created without a webhook and without event subscriptions.
// hookUrl is where GitHub sends events, by default publicUrl/hooks/github.
export function githubManifest(
  publicUrl: string,
  name: string,
  options: { webhooks?: boolean; hookUrl?: string } = {},
) {
  const base = trimSlash(publicUrl);
  const webhooks = options.webhooks ?? true;
  const hookUrl = options.hookUrl ?? `${base}/hooks/github`;
  return {
    name,
    url: base,
    ...(webhooks ? { hook_attributes: { url: hookUrl, active: true } } : {}),
    redirect_url: `${base}/api/github/manifest/callback`,
    setup_url: `${base}/api/github/installed`,
    setup_on_update: true,
    public: false,
    default_permissions: {
      contents: "read",
      pull_requests: "write",
      issues: "write",
      metadata: "read",
    },
    ...(webhooks
      ? {
          default_events: [
            "pull_request",
            "issue_comment",
            "pull_request_review_comment",
          ],
        }
      : {}),
  };
}

// Where the browser posts the manifest form (field "manifest") to create the App.
// The App is private, so only the account that owns it can install it: name the
// organization to review an organization's repositories.
export function manifestFormUrl(
  webUrl: string,
  state: string,
  organization?: string,
) {
  const account = organization
    ? `/organizations/${encodeURIComponent(organization)}`
    : "";
  return `${trimSlash(webUrl)}${account}/settings/apps/new?state=${encodeURIComponent(state)}`;
}

// Exchanges the one-time code from the manifest redirect for the App's credentials.
export async function convertManifest(
  code: string,
  apiUrl: string = DEFAULT_API_URL,
) {
  const target = `/app-manifests/${encodeURIComponent(code)}/conversions`;
  const reply = await call<GhConversion>(
    trimSlash(apiUrl),
    "POST",
    target,
    undefined,
  );
  if (reply.status === 404 || reply.status === 422) {
    throw new HostError(
      reply.status,
      "The GitHub App setup code expired or was already used; start again",
    );
  }
  if (reply.status !== 201 && reply.status !== 200)
    throw failure(reply.status, "POST", target, reply.headers, reply.data);
  const app = reply.data;
  return {
    appId: String(app.id),
    slug: app.slug,
    privateKey: app.pem,
    webhookSecret: app.webhook_secret ?? "",
    clientId: app.client_id,
    htmlUrl: app.html_url,
    owner: app.owner.login,
  };
}

export function installUrl(webUrl: string, slug: string) {
  return `${trimSlash(webUrl)}/apps/${encodeURIComponent(slug)}/installations/new`;
}
