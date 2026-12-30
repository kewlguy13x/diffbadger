// Azure DevOps (Azure Repos Git) adapter, authenticated with a personal access
// token or an Entra ID service principal (see azureAuth.ts).
// Azure DevOps has no unified patch API, so patches are computed here from file
// contents read at both commits.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { structuredPatch } from "diff";
import type { RepoFile } from "../../shared/types.ts";
import {
  SUMMARY_MARKER,
  type ChangedFile,
  type Changes,
  type HookStatus,
  type HostClient,
  type HostEvent,
  type PolledComment,
  type PublishResult,
  type PublishState,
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
import { createAzureAuth, type AzureCredential } from "./azureAuth.ts";

export type AzureConfig = {
  connectionId: string;
  orgUrl: string; // https://dev.azure.com/org, no trailing slash
  credential: AzureCredential;
  // Microsoft sign-in address for service principals; Microsoft's public
  // cloud when unset. Tests point it at a fake.
  loginUrl?: string;
  // Secret that signs DiffBadger's comment markers. It should stay the same
  // when the credential is replaced, so earlier comments are still recognised.
  // Without it markers are signed with the PAT or client secret.
  markerKey?: string;
  // The address this install's hook URLs start with (its public URL). Service
  // hooks pointing anywhere else belong to another install and are left
  // alone. Without it, ensureHook takes it from the callback URL and the
  // other hook calls consider every DiffBadger hook on the repository.
  hookBase?: string;
};

const API_VERSION = "7.1";
const PAGE = 100;
const CONTENT_CONCURRENCY = 6;
// Larger edit distances are not diffed: Myers' diff runs in O(N * D) and
// blocks the event loop, and a change that size is not reviewable anyway.
const MAX_EDIT_LENGTH = 5_000;
const HOOK_USER = "diffbadger";
const HOOK_EVENTS = [
  "git.pullrequest.created",
  "git.pullrequest.updated",
  "ms.vss-code.git-pullrequest-comment-event",
];
const COMMIT_SHA = /^[0-9a-f]{40}$/i;
// Azure DevOps sample payloads (test notifications) use this repository ID.
const SAMPLE_REPO_ID = "4bc14d40-c903-45e2-872e-0462c7748079";
const ZERO_GUID = "00000000-0000-0000-0000-000000000000";

// Only the response fields the adapter reads.
type AzIdentity = { uniqueName?: string; displayName?: string };
type AzRepo = {
  id: string;
  name: string;
  defaultBranch?: string;
  project: { id: string; name: string };
};
type AzPull = {
  pullRequestId: number;
  title?: string;
  description?: string;
  status: string;
  createdBy?: AzIdentity;
  creationDate?: string;
  isDraft?: boolean;
  labels?: { name: string; active?: boolean }[];
  sourceRefName: string;
  targetRefName: string;
  lastMergeSourceCommit?: { commitId: string };
  lastMergeTargetCommit?: { commitId: string };
};
type AzIteration = {
  id: number;
  sourceRefCommit?: { commitId: string };
  commonRefCommit?: { commitId: string };
};
type AzChange = {
  item?: { path?: string; isFolder?: boolean; gitObjectType?: string };
  changeType: string;
  originalPath?: string;
  sourceServerItem?: string;
};
type AzItem = {
  path: string;
  objectId?: string;
  isFolder?: boolean;
  gitObjectType?: string;
  content?: string;
  contentMetadata?: { isBinary?: boolean };
};
type AzComment = {
  parentCommentId?: number;
  _links?: { self?: { href?: string } };
  id: number;
  content?: string;
  isDeleted?: boolean;
  author?: AzIdentity;
  commentType?: number | string; // 1 or "text" for people's comments
  publishedDate?: string;
};
type AzThread = {
  id: number;
  isDeleted?: boolean;
  comments?: AzComment[];
  threadContext?: { filePath?: string } | null;
};
type AzSubscription = {
  id: string;
  status: string;
  eventType: string;
  publisherId: string;
  consumerId: string;
  consumerActionId: string;
  resourceVersion?: string;
  publisherInputs?: Record<string, string>;
  consumerInputs?: Record<string, string>;
};
type AzNotification = {
  id: number;
  createdDate?: string;
  modifiedDate?: string;
  result?: string;
  status?: string;
  details?: { errorMessage?: string; errorDetail?: string };
};

// Service accounts in Azure DevOps say so in the display name ("Project
// Collection Build Service"), carry a GUID in the unique name ("Build\<guid>"),
// or have a unique name that is neither an email address nor DOMAIN\user.
function isServiceIdentity(uniqueName: string, displayName = ""): boolean {
  if (/build service/i.test(displayName)) return true;
  if (
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(
      uniqueName,
    )
  )
    return true;
  if (/^[^@\s]+@[^@\s]+$/.test(uniqueName)) return false;
  if (/^[^\\\s]+\\[^\\\s]+$/.test(uniqueName)) return false;
  return true;
}

function stripHeads(ref: string | undefined): string {
  return (ref ?? "").replace(/^refs\/heads\//, "");
}

function noSlash(path: string): string {
  return path.replace(/^\/+/, "");
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function orgName(orgUrl: string): string {
  const url = new URL(orgUrl);
  const segments = url.pathname.split("/").filter(Boolean);
  // Legacy https://org.visualstudio.com URLs carry the org in the host name.
  return segments.at(-1) ?? url.hostname.split(".")[0];
}

function isBinaryText(content: string): boolean {
  return content.includes("\0");
}

// Unified hunks between two texts, in git's numbering (an empty side starts at
// the line before the change, so a new file reads "@@ -0,0 +1,n @@"), or null
// when the texts differ by more than MAX_EDIT_LENGTH edits.
function hunksBetween(oldText: string, newText: string) {
  const patch = structuredPatch(
    "a",
    "b",
    oldText,
    newText,
    undefined,
    undefined,
    { context: 3, maxEditLength: MAX_EDIT_LENGTH },
  );
  if (!patch) return null;
  let additions = 0;
  let deletions = 0;
  const parts: string[] = [];
  for (const h of patch.hunks) {
    const oldStart = h.oldLines === 0 ? h.oldStart - 1 : h.oldStart;
    const newStart = h.newLines === 0 ? h.newStart - 1 : h.newStart;
    parts.push(`@@ -${oldStart},${h.oldLines} +${newStart},${h.newLines} @@`);
    for (const line of h.lines) {
      if (line.startsWith("+")) additions++;
      else if (line.startsWith("-")) deletions++;
      parts.push(line);
    }
  }
  return {
    patch: parts.length ? parts.join("\n") : undefined,
    additions,
    deletions,
  };
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function changeStatus(changeType: string): ChangedFile["status"] {
  // changeType is a flags string such as "edit", "add" or "edit, rename".
  const flags = changeType.toLowerCase();
  if (flags.includes("rename")) return "renamed";
  if (flags.includes("add")) return "added";
  if (flags.includes("delete")) return "removed";
  return "modified";
}

function hookStatusDetail(status: string): string {
  switch (status) {
    case "disabledBySystem":
      return "Azure DevOps disabled the service hook after repeated delivery failures";
    case "onProbation":
      return "Azure DevOps put the service hook on probation after delivery failures";
    case "disabledByUser":
      return "Someone disabled the service hook in Azure DevOps";
    case "disabledByInactiveIdentity":
      return "Azure DevOps disabled the service hook because its owner is inactive";
    default:
      return `The service hook is ${status}`;
  }
}

function newestTime(n: AzNotification): string {
  return n.modifiedDate ?? n.createdDate ?? "";
}

function isFileEntry(e: AzChange): boolean {
  return Boolean(
    e.item?.path && !e.item.isFolder && e.item.gitObjectType !== "tree",
  );
}

// The install's public URL, from a hook URL such as {base}/hooks/azure/{id}.
function pathOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).pathname : undefined;
  } catch {
    return undefined;
  }
}

function lineCount(text: string | undefined): number {
  if (!text) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function baseOfHookUrl(callbackUrl: string): string {
  const at = callbackUrl.indexOf("/hooks/");
  return at >= 0 ? callbackUrl.slice(0, at) : new URL(callbackUrl).origin;
}

function isUnder(url: string | undefined, base: string): boolean {
  const root = base.replace(/\/+$/, "");
  return !!url && (url === root || url.startsWith(root + "/"));
}

export function createAzureClient(config: AzureConfig): HostClient {
  const orgUrl = config.orgUrl.replace(/\/+$/, "");
  const org = orgName(orgUrl);
  const auth = createAzureAuth(config.credential, {
    loginUrl: config.loginUrl,
  });
  const servicePrincipal = auth.kind === "servicePrincipal";

  function buildUrl(
    path: string,
    query: Record<string, string | number> = {},
  ): string {
    const url = new URL(orgUrl + path);
    for (const [key, value] of Object.entries(query))
      url.searchParams.set(key, String(value));
    url.searchParams.set("api-version", API_VERSION);
    return url.toString();
  }

  // A bad token gets 401, 203 with an HTML sign-in page, or a redirect to sign in.
  const rejected = (status: number) =>
    status === 401 || status === 203 || (status >= 300 && status < 400);

  async function send(
    method: string,
    url: string,
    body: string | undefined,
  ): Promise<Response> {
    const authorization = await auth.header();
    try {
      return await fetch(url, {
        method,
        headers: {
          authorization,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body,
        redirect: "manual",
      });
    } catch {
      throw new HostError(502, "Could not reach Azure DevOps");
    }
  }

  async function call<T>(
    method: string,
    path: string,
    options: { query?: Record<string, string | number>; body?: unknown } = {},
  ): Promise<T> {
    const url = buildUrl(path, options.query);
    const body =
      options.body === undefined ? undefined : JSON.stringify(options.body);
    let response = await send(method, url, body);
    // A service principal's token can be revoked or expire early; sign in
    // again once before giving up.
    if (rejected(response.status) && auth.renew()) {
      await response.body?.cancel();
      response = await send(method, url, body);
    }
    if (rejected(response.status)) {
      throw new HostError(
        401,
        servicePrincipal
          ? "Azure DevOps rejected the service principal; check that it was added to the organization"
          : "Azure DevOps rejected the access token",
      );
    }
    const text = await response.text();
    if (!response.ok) {
      if (response.status === 403)
        throw new HostError(
          403,
          servicePrincipal
            ? "Azure DevOps denied access; check the service principal's permissions"
            : "Azure DevOps denied access; check the token scopes",
        );
      if (response.status === 404)
        throw new HostError(404, "Not found on Azure DevOps");
      let message = "";
      try {
        message = String(
          (JSON.parse(text) as { message?: string }).message ?? "",
        );
      } catch {
        // Not JSON; keep the status only.
      }
      const suffix = message ? `: ${message.slice(0, 200)}` : "";
      throw new HostError(
        response.status,
        `Azure DevOps returned ${response.status}${suffix}`,
      );
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HostError(502, "Azure DevOps sent a response that is not JSON");
    }
  }

  function repoPath(repo: RepoRef): string {
    return `/${encodeURIComponent(repo.extra.projectId)}/_apis/git/repositories/${encodeURIComponent(repo.externalId)}`;
  }

  function repoShortName(repo: RepoRef): string {
    return repo.name.slice(repo.name.lastIndexOf("/") + 1);
  }

  function toRepoRef(r: AzRepo): RepoRef {
    return {
      connectionId: config.connectionId,
      externalId: r.id,
      name: `${org}/${r.project.name}/${r.name}`,
      defaultBranch: stripHeads(r.defaultBranch) || "main",
      extra: { project: r.project.name, projectId: r.project.id },
    };
  }

  function toPull(repo: RepoRef, p: AzPull): PullFacts {
    const author = p.createdBy?.uniqueName ?? "";
    return {
      number: p.pullRequestId,
      title: p.title ?? "",
      body: p.description ?? "",
      author,
      authorIsBot: isServiceIdentity(author, p.createdBy?.displayName),
      draft: Boolean(p.isDraft),
      state: p.status === "active" ? "open" : "closed",
      labels: (p.labels ?? [])
        .filter((l) => l.active !== false)
        .map((l) => l.name),
      targetBranch: stripHeads(p.targetRefName),
      sourceBranch: stripHeads(p.sourceRefName),
      headSha: p.lastMergeSourceCommit?.commitId ?? "",
      baseSha: p.lastMergeTargetCommit?.commitId ?? "",
      url: `${orgUrl}/${encodeURIComponent(repo.extra.project)}/_git/${encodeURIComponent(repoShortName(repo))}/pullrequest/${p.pullRequestId}`,
    };
  }

  async function listPulls(
    repo: RepoRef,
    status: "active" | "all",
    maxPages = Infinity,
  ): Promise<AzPull[]> {
    const pulls: AzPull[] = [];
    for (let page = 0; page < maxPages; page++) {
      const body = await call<{ value: AzPull[] }>(
        "GET",
        `${repoPath(repo)}/pullrequests`,
        {
          query: {
            "searchCriteria.status": status,
            $top: PAGE,
            $skip: page * PAGE,
          },
        },
      );
      pulls.push(...body.value);
      if (body.value.length < PAGE) break;
    }
    return pulls;
  }

  function versionQuery(ref: string): Record<string, string> {
    const isCommit = COMMIT_SHA.test(ref);
    return {
      "versionDescriptor.version": isCommit ? ref : stripHeads(ref),
      "versionDescriptor.versionType": isCommit ? "commit" : "branch",
    };
  }

  // One file's text at a ref, or null when it does not exist there.
  async function readItem(
    repo: RepoRef,
    ref: string,
    path: string,
  ): Promise<{ content: string; binary: boolean; sha: string } | null> {
    try {
      const item = await call<AzItem>("GET", `${repoPath(repo)}/items`, {
        query: {
          path: "/" + noSlash(path),
          ...versionQuery(ref),
          includeContent: "true",
          $format: "json",
        },
      });
      const content = item.content ?? "";
      return {
        content,
        binary:
          Boolean(item.contentMetadata?.isBinary) || isBinaryText(content),
        sha: item.objectId ?? "",
      };
    } catch (error) {
      if (error instanceof HostError && error.status === 404) return null;
      throw error;
    }
  }

  async function listItems(repo: RepoRef, ref: string): Promise<AzItem[]> {
    const body = await call<{ value: AzItem[] }>(
      "GET",
      `${repoPath(repo)}/items`,
      {
        query: { scopePath: "/", recursionLevel: "Full", ...versionQuery(ref) },
      },
    );
    return body.value;
  }

  function isFile(item: AzItem): boolean {
    return !item.isFolder && (item.gitObjectType ?? "blob") === "blob";
  }

  // Turn host change entries into ChangedFiles by reading both sides. Files
  // skip matches are listed without reading their contents.
  async function buildFiles(
    repo: RepoRef,
    entries: AzChange[],
    baseSha: string,
    headSha: string,
    skip?: (path: string) => boolean,
  ): Promise<ChangedFile[]> {
    return mapLimit(
      entries.filter(isFileEntry),
      CONTENT_CONCURRENCY,
      async (entry) => {
        const path = noSlash(entry.item!.path!);
        const status = changeStatus(entry.changeType);
        const from = entry.originalPath ?? entry.sourceServerItem;
        const previousPath =
          status === "renamed" && from ? noSlash(from) : undefined;
        if (skip?.(path) || (previousPath && skip?.(previousPath))) {
          const file: ChangedFile = {
            path,
            status,
            additions: 0,
            deletions: 0,
          };
          if (previousPath) file.previousPath = previousPath;
          return file;
        }
        const before =
          status === "added"
            ? null
            : await readItem(repo, baseSha, previousPath ?? path);
        const after =
          status === "removed" ? null : await readItem(repo, headSha, path);
        const file: ChangedFile = { path, status, additions: 0, deletions: 0 };
        if (previousPath) file.previousPath = previousPath;
        if (before?.binary || after?.binary) {
          file.binary = true;
          return file;
        }
        const diff = hunksBetween(before?.content ?? "", after?.content ?? "");
        // Too different to diff: listed with no text diff, and with every line
        // counted as changed, so the review reports it as a gap and size rules
        // still see it.
        if (!diff) {
          file.additions = lineCount(after?.content);
          file.deletions = lineCount(before?.content);
          return file;
        }
        file.additions = diff.additions;
        file.deletions = diff.deletions;
        if (diff.patch) file.patch = diff.patch;
        return file;
      },
    );
  }

  function iterationsPath(repo: RepoRef, pull: PullFacts) {
    return `${repoPath(repo)}/pullRequests/${pull.number}/iterations`;
  }

  async function listIterations(
    repo: RepoRef,
    pull: PullFacts,
  ): Promise<AzIteration[]> {
    return (
      await call<{ value: AzIteration[] }>("GET", iterationsPath(repo, pull))
    ).value;
  }

  function newestIteration(iterations: AzIteration[]): AzIteration | undefined {
    return iterations.length
      ? iterations.reduce((a, b) => (b.id > a.id ? b : a))
      : undefined;
  }

  // The pull request's own change entries as of one iteration.
  async function iterationEntries(
    repo: RepoRef,
    pull: PullFacts,
    iteration: AzIteration,
  ): Promise<AzChange[]> {
    const entries: AzChange[] = [];
    let skip = 0;
    for (;;) {
      const page = await call<{
        changeEntries?: AzChange[];
        nextSkip?: number;
        nextTop?: number;
      }>("GET", `${iterationsPath(repo, pull)}/${iteration.id}/changes`, {
        query: { $top: PAGE, $skip: skip },
      });
      entries.push(...(page.changeEntries ?? []));
      // The service caps $top on its own and says where to continue.
      if (!page.nextSkip || page.nextSkip <= skip) break;
      skip = page.nextSkip;
    }
    return entries;
  }

  async function fullChanges(
    repo: RepoRef,
    pull: PullFacts,
    skip?: (path: string) => boolean,
  ): Promise<ChangedFile[]> {
    const latest = newestIteration(await listIterations(repo, pull));
    if (!latest) return [];
    const entries = await iterationEntries(repo, pull, latest);
    const headSha = latest.sourceRefCommit?.commitId ?? pull.headSha;
    const mergeBase = latest.commonRefCommit?.commitId ?? pull.baseSha;
    return buildFiles(repo, entries, mergeBase, headSha, skip);
  }

  // Commit diff entries from sinceSha to the head, or null when sinceSha is
  // not an ancestor.
  async function incrementalEntries(
    repo: RepoRef,
    pull: PullFacts,
    sinceSha: string,
  ): Promise<AzChange[] | null> {
    const entries: AzChange[] = [];
    let skip = 0;
    for (;;) {
      let page: {
        behindCount?: number;
        changes?: AzChange[];
        allChangesIncluded?: boolean;
      };
      try {
        page = await call("GET", `${repoPath(repo)}/diffs/commits`, {
          query: {
            baseVersion: sinceSha,
            baseVersionType: "commit",
            targetVersion: pull.headSha,
            targetVersionType: "commit",
            $top: PAGE,
            $skip: skip,
          },
        });
      } catch (error) {
        // The old head was garbage collected after a force push.
        if (error instanceof HostError && error.status === 404) return null;
        throw error;
      }
      if ((page.behindCount ?? 0) > 0) return null;
      const changes = page.changes ?? [];
      entries.push(...changes);
      if (page.allChangesIncluded !== false || changes.length === 0) break;
      skip += changes.length;
    }
    return entries;
  }

  // Merging the target branch into the source ("Update branch") moves the
  // merge base, and the commit diff then holds target branch changes the pull
  // request does not make. Returns the pull request's own entries against the
  // new merge base when that happened, for `ownLines`.
  async function ownEntries(
    repo: RepoRef,
    pull: PullFacts,
    sinceSha: string,
  ): Promise<{ entries: AzChange[]; base: string } | null> {
    const iterations = await listIterations(repo, pull);
    const latest = newestIteration(iterations);
    const base = latest?.commonRefCommit?.commitId;
    if (!latest || !base) return null;
    const since = iterations.find(
      (i) => i.sourceRefCommit?.commitId === sinceSha,
    );
    if (since && since.commonRefCommit?.commitId === base) return null;
    return { entries: await iterationEntries(repo, pull, latest), base };
  }

  async function listThreads(repo: RepoRef, pr: number): Promise<AzThread[]> {
    const body = await call<{ value: AzThread[] }>(
      "GET",
      `${repoPath(repo)}/pullRequests/${pr}/threads`,
    );
    return body.value.filter((t) => !t.isDeleted);
  }

  async function createThread(
    repo: RepoRef,
    pull: PullFacts,
    content: string,
    extra: Record<string, unknown>,
  ) {
    repo.beforeComment?.();
    return call<AzThread>(
      "POST",
      `${repoPath(repo)}/pullRequests/${pull.number}/threads`,
      {
        body: {
          comments: [{ parentCommentId: 0, content, commentType: 1 }],
          ...extra,
        },
      },
    );
  }

  // DiffBadger's subscriptions for the repository, only those under base when
  // one is known.
  async function listSubscriptions(
    repo: RepoRef,
    base = config.hookBase,
  ): Promise<AzSubscription[]> {
    const body = await call<{ value: AzSubscription[] }>(
      "GET",
      "/_apis/hooks/subscriptions",
      {
        query: {
          publisherId: "tfs",
          consumerId: "webHooks",
          consumerActionId: "httpRequest",
        },
      },
    );
    // Ours are recognised by repository, event type and the Basic auth user name,
    // so nothing has to be stored between ensureHook and removeHook.
    return body.value.filter(
      (s) =>
        s.publisherId === "tfs" &&
        s.consumerId === "webHooks" &&
        HOOK_EVENTS.includes(s.eventType) &&
        s.publisherInputs?.repository === repo.externalId &&
        s.consumerInputs?.basicAuthUsername === HOOK_USER &&
        (!base || isUnder(s.consumerInputs?.url, base)),
    );
  }

  function subscriptionBody(
    repo: RepoRef,
    eventType: string,
    callbackUrl: string,
    secret: string,
  ) {
    return {
      publisherId: "tfs",
      eventType,
      resourceVersion: "1.0",
      consumerId: "webHooks",
      consumerActionId: "httpRequest",
      publisherInputs: {
        projectId: repo.extra.projectId,
        repository: repo.externalId,
      },
      consumerInputs: {
        url: callbackUrl,
        basicAuthUsername: HOOK_USER,
        basicAuthPassword: secret,
      },
    };
  }

  async function latestNotifications(
    subscriptions: AzSubscription[],
  ): Promise<AzNotification[]> {
    const lists = await Promise.all(
      subscriptions.map((s) =>
        call<{ value: AzNotification[] }>(
          "GET",
          `/_apis/hooks/subscriptions/${encodeURIComponent(s.id)}/notifications`,
          {
            query: { maxResults: 5 },
          },
        ),
      ),
    );
    return lists
      .flatMap((l) => l.value)
      .filter((n) => n.result === "succeeded" || n.result === "failed")
      .sort(
        (a, b) => newestTime(b).localeCompare(newestTime(a)) || b.id - a.id,
      );
  }

  function failureDetail(n: AzNotification): string {
    const reason = n.details?.errorMessage ?? n.details?.errorDetail;
    return reason
      ? `Last delivery failed: ${reason.slice(0, 200)}`
      : "Last delivery failed";
  }

  function markers(repo: RepoRef, pr: number) {
    // Comments here are posted under the credential's identity, so anyone
    // on the pull request could post a look-alike marker. DiffBadger's
    // markers carry a signature keyed by a secret, and only signed ones
    // count. New markers use markerKey when set; markers signed with the
    // PAT, as before markerKey existed, still count while that PAT is in use.
    const legacy =
      config.credential.kind === "pat"
        ? config.credential.pat
        : config.credential.clientSecret;
    const keys = [...new Set([config.markerKey ?? legacy, legacy])];
    const sign = (what: string, key = keys[0]) =>
      createHmac("sha256", key)
        .update(`diffbadger:${repo.externalId}:${pr}:${what}`)
        .digest("hex")
        .slice(0, 20);
    const isSigned = (what: string, sig: string) =>
      keys.some((key) => sign(what, key) === sig);
    const summarySigs = keys.map(
      (key) => `<!-- diffbadger:sig ${sign("summary", key)} -->`,
    );
    function findings(threads: AzThread[]) {
      const result: Record<string, string> = {};
      for (const thread of threads) {
        const root = thread.comments?.[0];
        if (
          !thread.threadContext?.filePath ||
          !root ||
          root.isDeleted ||
          root.parentCommentId
        )
          continue;
        const match = /<!-- diffbadger:finding (\S+) ([0-9a-f]{20}) -->$/.exec(
          root.content?.trim() ?? "",
        );
        if (match && isSigned(match[1], match[2])) result[thread.id] = match[1];
      }
      return result;
    }
    return { sign, summarySigs, findings };
  }

  return {
    host: "Azure DevOps",
    async findingThreads(repo, pr) {
      return markers(repo, pr).findings(await listThreads(repo, pr));
    },
    async threadKind(repo, pr, id) {
      const thread = await call<AzThread>(
        "GET",
        `${repoPath(repo)}/pullRequests/${pr}/threads/${encodeURIComponent(id)}`,
      );
      if (thread.isDeleted || String(thread.id) !== id) return null;
      return thread.threadContext?.filePath ? "inline" : "conversation";
    },

    async listRepos() {
      const body = await call<{ value: AzRepo[] }>(
        "GET",
        "/_apis/git/repositories",
      );
      return body.value
        .map(toRepoRef)
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async listOpenPulls(repo) {
      return (await listPulls(repo, "active")).map((p) => toPull(repo, p));
    },

    async linkedItems(repo, pull) {
      const { value } = await call<{ value: { id: string }[] }>(
        "GET",
        repoPath(repo) + "/pullRequests/" + pull.number + "/workitems",
      );
      const items: string[] = [];
      for (const { id } of value.slice(0, 3)) {
        if (!/^\d+$/.test(id)) continue;
        const { fields } = await call<{ fields: Record<string, string> }>(
          "GET",
          "/" +
            encodeURIComponent(repo.extra.projectId) +
            "/_apis/wit/workitems/" +
            id,
        );
        if (fields["System.TeamProject"] !== repo.extra.project) continue;
        items.push(
          [
            "AB#" + id,
            fields["System.Title"],
            fields["Microsoft.VSTS.Common.AcceptanceCriteria"],
            fields["System.Description"],
          ]
            .join("\n")
            .replace(/<[^>]*>/g, " ")
            .slice(0, 2500),
        );
      }
      return items;
    },
    async getPull(repo, number) {
      return toPull(
        repo,
        await call<AzPull>("GET", `${repoPath(repo)}/pullrequests/${number}`),
      );
    },

    async listChanges(repo, pull, sinceSha, options): Promise<Changes> {
      const skip = options?.skip;
      if (sinceSha) {
        const entries = await incrementalEntries(repo, pull, sinceSha);
        if (entries) {
          const own = await ownEntries(repo, pull, sinceSha);
          if (!own)
            return {
              files: await buildFiles(
                repo,
                entries,
                sinceSha,
                pull.headSha,
                skip,
              ),
              incremental: true,
              forcePushed: false,
            };
          // Files only the target branch changed are never read.
          const pathsOf = (list: AzChange[]) =>
            new Set(
              list.filter(isFileEntry).map((e) => noSlash(e.item!.path!)),
            );
          const prPaths = pathsOf(own.entries);
          const changed = pathsOf(entries);
          const within = (paths: Set<string>) => (e: AzChange) =>
            isFileEntry(e) && paths.has(noSlash(e.item!.path!));
          const [files, whole] = await Promise.all([
            buildFiles(
              repo,
              entries.filter(within(prPaths)),
              sinceSha,
              pull.headSha,
              skip,
            ),
            buildFiles(
              repo,
              own.entries.filter(within(changed)),
              own.base,
              pull.headSha,
              skip,
            ),
          ]);
          return {
            files: ownLines(files, whole),
            incremental: true,
            forcePushed: false,
          };
        }
        return {
          files: await fullChanges(repo, pull, skip),
          incremental: false,
          forcePushed: true,
        };
      }
      return {
        files: await fullChanges(repo, pull, skip),
        incremental: false,
        forcePushed: false,
      };
    },

    async readFile(repo, ref, path): Promise<RepoFile | null> {
      const item = await readItem(repo, ref, path);
      return item ? { content: item.content, sha: item.sha } : null;
    },

    async findFiles(repo, ref, names) {
      const wanted = new Set(names);
      return (await listItems(repo, ref))
        .filter((i) => isFile(i) && wanted.has(baseName(i.path)))
        .map((i) => noSlash(i.path))
        .sort();
    },

    async listFiles(repo, ref) {
      return (await listItems(repo, ref))
        .filter((i) => isFile(i))
        .map((i) => noSlash(i.path))
        .sort();
    },

    async listBranches(repo) {
      const body = await call<{ value: { name: string }[] }>(
        "GET",
        `${repoPath(repo)}/refs`,
        {
          query: { filter: "heads/" },
        },
      );
      return body.value.map((r) => stripHeads(r.name)).sort();
    },

    async listLabels(repo) {
      const names = new Set<string>();
      for (const p of await listPulls(repo, "all", 1)) {
        for (const label of p.labels ?? [])
          if (label.active !== false) names.add(label.name);
      }
      return [...names].sort().map((name) => ({ name }));
    },

    async recentAuthors(repo) {
      return countRecentAuthors(
        (await listPulls(repo, "all", 1)).map((p) => {
          const name = p.createdBy?.uniqueName ?? "";
          return {
            name,
            bot: isServiceIdentity(name, p.createdBy?.displayName),
            createdAt: p.creationDate ?? "",
          };
        }),
      );
    },

    async listFolders(repo) {
      return countFolders(
        (await listItems(repo, repo.defaultBranch))
          .filter(isFile)
          .map((i) => noSlash(i.path)),
      );
    },

    async publish(
      repo,
      pull,
      review,
      prior: PublishState,
    ): Promise<PublishResult> {
      const { sign, summarySigs, findings } = markers(repo, pull.number);
      const content = withSummaryMarker(review.summary) + `\n${summarySigs[0]}`;
      const threadsPath = `${repoPath(repo)}/pullRequests/${pull.number}/threads`;
      let threads: AzThread[] | undefined;
      const loadThreads = async () =>
        (threads ??= await listThreads(repo, pull.number));

      let summaryThreadId = prior.summaryThreadId;
      let summaryCommentId = prior.summaryCommentId;
      let edited = false;
      if (summaryThreadId && summaryCommentId) {
        try {
          repo.beforeComment?.();
          await call(
            "PATCH",
            `${threadsPath}/${summaryThreadId}/comments/${summaryCommentId}`,
            { body: { content } },
          );
          edited = true;
        } catch (error) {
          // Someone deleted the thread, or a new token belongs to someone
          // else who may not edit it; find or create it again below.
          if (!(
            error instanceof HostError && [403, 404].includes(error.status)
          ))
            throw error;
        }
      }
      if (!edited) {
        let found: { thread: AzThread; comment: AzComment } | undefined;
        for (const thread of await loadThreads()) {
          const comment = (thread.comments ?? []).find(
            (c) =>
              !c.isDeleted &&
              !!c.content?.includes(SUMMARY_MARKER) &&
              summarySigs.some((sig) => c.content!.includes(sig)),
          );
          if (comment) {
            found = { thread, comment };
            break;
          }
        }
        if (found) {
          try {
            repo.beforeComment?.();
            await call(
              "PATCH",
              `${threadsPath}/${found.thread.id}/comments/${found.comment.id}`,
              { body: { content } },
            );
            summaryThreadId = String(found.thread.id);
            summaryCommentId = String(found.comment.id);
          } catch (error) {
            // Anyone who reads the thread can copy the marker into their own
            // comment, which DiffBadger may not edit; post a new summary then.
            if (!(
              error instanceof HostError && [403, 404].includes(error.status)
            ))
              throw error;
            found = undefined;
          }
        }
        if (!found) {
          const thread = await createThread(repo, pull, content, {
            status: "active",
          });
          summaryThreadId = String(thread.id);
          summaryCommentId = String(thread.comments?.[0]?.id ?? 1);
        }
      }

      const posted = new Set(prior.inlineKeys);
      const inlineThreads = { ...prior.inlineThreads };
      const rejected: string[] = [];
      const pending = review.inline.filter((c) => !posted.has(c.key));
      if (pending.length || (!prior.inlineThreads && prior.inlineKeys.length)) {
        // Keys already on the pull request (for example after a partly failed
        // publish) count as posted.
        const recovered = findings(await loadThreads());
        Object.assign(inlineThreads, recovered);
        for (const key of Object.values(recovered)) posted.add(key);
      }
      for (const inline of pending) {
        if (posted.has(inline.key)) continue;
        try {
          const thread = await createThread(
            repo,
            pull,
            `${inline.body}\n\n<!-- diffbadger:finding ${inline.key} ${sign(inline.key)} -->`,
            {
              status: "active",
              threadContext: {
                filePath: "/" + noSlash(inline.path),
                rightFileStart: { line: inline.line, offset: 1 },
                rightFileEnd: { line: inline.line, offset: 1 },
              },
            },
          );
          posted.add(inline.key);
          inlineThreads[thread.id] = inline.key;
        } catch (error) {
          if (error instanceof HostError && error.status === 400)
            rejected.push(inline.key);
          else throw error;
        }
      }
      return {
        summaryThreadId,
        summaryCommentId,
        inlineKeys: [...posted],
        inlineThreads,
        rejected,
      };
    },

    async reply(repo, pull, body) {
      // Closed so command acknowledgements never block a comment resolution policy.
      await createThread(repo, pull, body, { status: "closed" });
    },

    async listComments(repo, since, prs) {
      // Azure DevOps has no repo-wide comment feed, so each open pull request's
      // threads are read. Only replies are useful on file threads.
      const found: PolledComment[] = [];
      for (const pr of prs) {
        const body = await call<{ value: AzThread[] }>(
          "GET",
          `${repoPath(repo)}/pullRequests/${pr}/threads`,
        );
        for (const thread of body.value) {
          if (thread.isDeleted) continue;
          const inline = !!thread.threadContext?.filePath;
          for (const c of thread.comments ?? []) {
            if (c.isDeleted || (inline && !c.parentCommentId)) continue;
            if (c.commentType !== 1 && c.commentType !== "text") continue;
            const at = c.publishedDate ?? "";
            // Azure returns up to seven fractional digits, so compare as times.
            if (!(Date.parse(at) >= Date.parse(since))) continue;
            const actor = c.author?.uniqueName ?? "";
            found.push({
              id: inline
                ? `inline:${pr}:${thread.id}:${c.id}`
                : `${thread.id}:${c.id}`,
              ...(c.parentCommentId
                ? {
                    threadId: String(thread.id),
                    threadKind: inline ? "inline" : "conversation",
                  }
                : {}),
              pr,
              actor,
              actorIsBot: isServiceIdentity(actor, c.author?.displayName),
              body: c.content ?? "",
              createdAt: at,
            });
          }
        }
      }
      found.sort(
        (a, b) =>
          Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.pr - b.pr,
      );
      return { comments: found, truncated: false };
    },

    async hasWriteAccess(_repo, user) {
      // Commenting in a private project already requires project membership, and
      // reading Git permissions needs more than a PAT can reliably do, so only
      // service accounts are refused.
      return Boolean(user) && !isServiceIdentity(user);
    },

    async ensureHook(repo, callbackUrl, secret) {
      // Ours are under this install's base, or carry this repository's own
      // callback path under an address the install used before (the path
      // holds DiffBadger's repository ID, which no other install shares).
      const base = config.hookBase ?? baseOfHookUrl(callbackUrl);
      const path = pathOf(callbackUrl);
      const existing = (await listSubscriptions(repo, "")).filter(
        (s) =>
          isUnder(s.consumerInputs?.url, base) ||
          (!!path && pathOf(s.consumerInputs?.url) === path),
      );
      for (const eventType of HOOK_EVENTS) {
        const body = subscriptionBody(repo, eventType, callbackUrl, secret);
        const matches = existing.filter(
          (s) =>
            s.eventType === eventType && s.consumerInputs?.url === callbackUrl,
        );
        const keep = matches[0];
        if (!keep) {
          await call("POST", "/_apis/hooks/subscriptions", { body });
        } else {
          // Azure DevOps masks the password when listing, so it cannot be
          // compared; rewrite it to make sure the current secret is in place.
          await call(
            "PUT",
            `/_apis/hooks/subscriptions/${encodeURIComponent(keep.id)}`,
            {
              body: { ...body, id: keep.id, status: "enabled" },
            },
          );
        }
        // This install's subscriptions for an old callback URL would deliver twice.
        for (const stale of existing.filter(
          (s) =>
            s.eventType === eventType && s.consumerInputs?.url !== callbackUrl,
        )) {
          await call(
            "DELETE",
            `/_apis/hooks/subscriptions/${encodeURIComponent(stale.id)}`,
          );
        }
        for (const duplicate of matches.slice(1)) {
          await call(
            "DELETE",
            `/_apis/hooks/subscriptions/${encodeURIComponent(duplicate.id)}`,
          );
        }
      }
    },

    async removeHook(repo) {
      for (const s of await listSubscriptions(repo)) {
        await call(
          "DELETE",
          `/_apis/hooks/subscriptions/${encodeURIComponent(s.id)}`,
        );
      }
    },

    async hookStatus(repo): Promise<HookStatus> {
      const subscriptions = await listSubscriptions(repo);
      if (!subscriptions.length)
        return {
          status: "failing",
          detail: "No service hook is set up for this repository",
        };
      const notifications = await latestNotifications(subscriptions);
      const lastAt = notifications[0]
        ? newestTime(notifications[0]) || undefined
        : undefined;
      const disabled = subscriptions.find((s) => s.status !== "enabled");
      if (disabled)
        return {
          status: "failing",
          lastAt,
          detail: hookStatusDetail(disabled.status),
        };
      const missing = HOOK_EVENTS.filter(
        (e) => !subscriptions.some((s) => s.eventType === e),
      );
      if (missing.length)
        return {
          status: "failing",
          lastAt,
          detail: `Service hook missing for ${missing.join(", ")}`,
        };
      const newest = notifications[0];
      if (!newest) return { status: "unknown", detail: "No deliveries yet" };
      if (newest.result === "succeeded") return { status: "ok", lastAt };
      return { status: "failing", lastAt, detail: failureDetail(newest) };
    },

    async testHook(repo) {
      const subscriptions = await listSubscriptions(repo);
      if (!subscriptions.length)
        return {
          ok: false,
          detail: "No service hook is set up for this repository",
        };
      for (const s of subscriptions.filter((s) => s.status !== "enabled")) {
        // Azure DevOps keeps the stored password when the masked value is sent back.
        await call(
          "PUT",
          `/_apis/hooks/subscriptions/${encodeURIComponent(s.id)}`,
          { body: { ...s, status: "enabled" } },
        );
      }
      const target =
        subscriptions.find((s) => s.eventType === HOOK_EVENTS[0]) ??
        subscriptions[0];
      let notification = await call<AzNotification>(
        "POST",
        "/_apis/hooks/testnotifications",
        {
          body: { subscriptionId: target.id },
        },
      );
      if (
        notification.result !== "succeeded" &&
        notification.result !== "failed"
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        notification = await call<AzNotification>(
          "GET",
          `/_apis/hooks/subscriptions/${encodeURIComponent(target.id)}/notifications/${notification.id}`,
        );
      }
      if (notification.result === "succeeded")
        return { ok: true, detail: "Azure DevOps delivered a test event" };
      if (notification.result === "failed")
        return { ok: false, detail: failureDetail(notification) };
      return { ok: false, detail: "The test delivery has not finished yet" };
    },
  };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

type HookPayload = {
  id?: string; // the event's ID, kept when Azure DevOps retries it
  subscriptionId?: string;
  eventType?: string;
  message?: { text?: string };
  resource?: {
    pullRequestId?: number;
    status?: string;
    isDraft?: boolean;
    createdBy?: AzIdentity;
    repository?: { id?: string };
    lastMergeSourceCommit?: { commitId?: string };
    comment?: AzComment;
    pullRequest?: { pullRequestId?: number; repository?: { id?: string } };
  };
};

// Verify and reduce an Azure DevOps service hook delivery. Throws HostError(401)
// when the Basic auth credentials are wrong.
export function parseAzureWebhook(
  headers: Record<string, string | string[] | undefined>,
  rawBody: Buffer,
  secret: string,
  connectionId: string,
): HostEvent | null {
  const expected =
    "Basic " + Buffer.from(`${HOOK_USER}:${secret}`).toString("base64");
  // Comparing digests keeps timingSafeEqual happy with inputs of any length.
  if (
    !timingSafeEqual(
      digest(header(headers, "authorization") ?? ""),
      digest(expected),
    )
  ) {
    throw new HostError(401, "Service hook credentials do not match");
  }
  let payload: HookPayload;
  try {
    payload = JSON.parse(rawBody.toString("utf8")) as HookPayload;
  } catch {
    return null;
  }
  const resource = payload.resource ?? {};
  const deliveryId =
    typeof payload.id === "string" ? { deliveryId: payload.id } : {};
  const repoExternalId =
    resource.repository?.id ?? resource.pullRequest?.repository?.id ?? "";
  // Test notifications carry Microsoft's sample data, not a real pull request.
  if (
    payload.subscriptionId === ZERO_GUID ||
    repoExternalId === SAMPLE_REPO_ID
  ) {
    return { kind: "ping", connectionId, ...deliveryId };
  }

  if (payload.eventType === "ms.vss-code.git-pullrequest-comment-event") {
    const comment = resource.comment;
    if (
      comment?.isDeleted ||
      (comment?.commentType !== undefined &&
        comment.commentType !== "text" &&
        comment.commentType !== 1)
    )
      return null;
    const thread = comment?.parentCommentId
      ? /\/threads\/(\d+)\/comments\//i.exec(
          comment._links?.self?.href ?? "",
        )?.[1]
      : undefined;
    if (comment?.parentCommentId && !thread) return null;
    const author = resource.comment?.author ?? {};
    const pr = resource.pullRequest?.pullRequestId;
    if (!pr || !resource.pullRequest?.repository?.id) return null;
    return {
      kind: "comment",
      connectionId,
      repoExternalId: resource.pullRequest.repository.id,
      pr,
      actor: author.uniqueName ?? "",
      actorIsBot: isServiceIdentity(
        author.uniqueName ?? "",
        author.displayName,
      ),
      body: resource.comment?.content ?? "",
      ...(comment?.publishedDate ? { createdAt: comment.publishedDate } : {}),
      ...(thread ? { threadId: thread } : {}),
      ...deliveryId,
    };
  }

  if (
    payload.eventType !== "git.pullrequest.created" &&
    payload.eventType !== "git.pullrequest.updated"
  )
    return null;
  const pr = resource.pullRequestId;
  if (!pr || !repoExternalId) return null;
  // Messages read "<actor> <what happened> pull request <id> (<title>)".
  // Only the part before "pull request" is matched, so words in the title
  // cannot change the event.
  const text = (payload.message?.text ?? "").split(/ pull request\b/i)[0];
  const creator = resource.createdBy?.uniqueName ?? "";
  // The payload has no actor field. Updated messages start with the actor's
  // display name ("Jamal Hartnett updated the source branch of ..."), so use
  // that and fall back to the pull request author.
  const named =
    /^(.+?) (?:updated|published|completed|abandoned|reactivated|marked|set|converted|changed)\b/.exec(
      text,
    );
  const base = {
    kind: "pull" as const,
    connectionId,
    repoExternalId,
    pr,
    ...deliveryId,
  };

  if (payload.eventType === "git.pullrequest.created")
    return { ...base, action: "opened", actor: creator };
  const actor = named?.[1] ?? creator;
  if (resource.status === "completed" || resource.status === "abandoned")
    return { ...base, action: "closed", actor };
  // Azure DevOps only says a push happened in the message text; the payload
  // carries the new head but not the old one.
  if (/updated the source branch/i.test(text)) {
    return {
      ...base,
      action: "pushed",
      actor,
      after: resource.lastMergeSourceCommit?.commitId,
    };
  }
  if (/reactivated/i.test(text)) return { ...base, action: "reopened", actor };
  if (/published/i.test(text) && resource.isDraft === false)
    return { ...base, action: "ready", actor };
  // Edits, votes and drafts are not acted on.
  return null;
}
