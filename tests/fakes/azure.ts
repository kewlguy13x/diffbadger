// In-memory fake of the parts of the Azure DevOps REST API the adapter uses,
// served over node:http at http://127.0.0.1:{port}/{org}. Every file version is
// kept per commit, so items, iterations and commit diffs all work from history.
// It also plays Microsoft sign-in for one service principal at {loginUrl}.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { structuredPatch } from "diff";

export type FakeIdentity = { uniqueName: string; displayName: string };
export type FileEdits = Record<string, string | null>; // null deletes the file

type Commit = {
  sha: string;
  parents: string[];
  files: Map<string, string>;
  date: string;
};

export type FakeRepo = {
  id: string;
  name: string;
  project: { id: string; name: string };
  defaultBranch: string;
  branches: Map<string, string>;
};

type Iteration = {
  id: number;
  source: string;
  target: string;
  base: string;
  createdDate: string;
};

export type FakeComment = {
  id: number;
  parentCommentId: number;
  content: string;
  author: FakeIdentity;
  commentType: number;
  publishedDate: string;
  lastUpdatedDate: string;
  isDeleted: boolean;
};

export type FakeThread = {
  id: number;
  status: string;
  threadContext?: {
    filePath: string;
    rightFileStart?: { line: number; offset: number };
    rightFileEnd?: { line: number; offset: number };
  };
  comments: FakeComment[];
  isDeleted: boolean;
  publishedDate: string;
};

export type FakePull = {
  id: number;
  repoId: string;
  title: string;
  description: string;
  createdBy: FakeIdentity;
  creationDate: string;
  closedDate?: string;
  isDraft: boolean;
  labels: { id: string; name: string; active: boolean }[];
  sourceBranch: string;
  targetBranch: string;
  status: "active" | "completed" | "abandoned";
  iterations: Iteration[];
  threads: FakeThread[];
  workItems: number[]; // linked work item IDs
};

export type FakeWorkItem = {
  id: number;
  project: string; // project name
  title: string;
  description?: string;
  acceptanceCriteria?: string; // HTML, as Azure DevOps stores it
};

export type FakeSubscription = {
  id: string;
  status: string;
  eventType: string;
  publisherId: string;
  consumerId: string;
  consumerActionId: string;
  resourceVersion: string;
  publisherInputs: Record<string, string>;
  consumerInputs: Record<string, string>;
  createdDate: string;
  modifiedDate: string;
  failures: number; // consecutive failed deliveries
};

export type FakeNotification = {
  id: number;
  subscriptionId: string;
  eventType: string;
  createdDate: string;
  modifiedDate: string;
  result: "succeeded" | "failed";
  status: "completed";
  details: { errorMessage?: string; event?: unknown };
};

export type FakeAzureOptions = {
  org?: string;
  pat?: string;
  pageSize?: number; // cap on $top for iteration changes and commit diffs
  tokenSeconds?: number; // lifetime of service principal access tokens
};

// Azure DevOps' application ID; tokens must be requested for it.
const DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";

const MASK = "********";
// Like Azure DevOps, a hook is disabled after this many failed deliveries.
const FAILURES_BEFORE_DISABLE = 3;
const HOOK_EVENTS = new Set([
  "git.pullrequest.created",
  "git.pullrequest.updated",
  "ms.vss-code.git-pullrequest-comment-event",
]);
// Microsoft's sample repository used in test notifications.
const SAMPLE_REPO_ID = "4bc14d40-c903-45e2-872e-0462c7748079";
const ZERO_GUID = "00000000-0000-0000-0000-000000000000";
const SIGN_IN_PAGE =
  "<!DOCTYPE html><html><head><title>Azure DevOps Services | Sign In</title></head><body>Sign in</body></html>";

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function now(): string {
  return new Date().toISOString();
}

function newSha(): string {
  return randomBytes(20).toString("hex");
}

function blobId(content: string): string {
  const bytes = Buffer.from(content, "utf8");
  return createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

function noSlash(path: string): string {
  return path.replace(/^\/+/, "");
}

function parentFolder(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

function folderExists(files: Map<string, string>, folder: string): boolean {
  for (const path of files.keys())
    if (path.startsWith(folder + "/")) return true;
  return false;
}

type FileChange = { path: string; changeType: string; originalPath?: string };

// File level changes between two snapshots. A deleted and an added file with
// identical content are reported as one rename, like Azure DevOps does.
function compareFiles(
  before: Map<string, string>,
  after: Map<string, string>,
): FileChange[] {
  const added: string[] = [];
  const deleted: string[] = [];
  const changes: FileChange[] = [];
  for (const [path, content] of after) {
    if (!before.has(path)) added.push(path);
    else if (before.get(path) !== content)
      changes.push({ path, changeType: "edit" });
  }
  for (const path of before.keys()) if (!after.has(path)) deleted.push(path);
  for (const path of added) {
    const from = deleted.find((d) => before.get(d) === after.get(path));
    if (from) {
      deleted.splice(deleted.indexOf(from), 1);
      changes.push({ path, changeType: "rename", originalPath: from });
    } else {
      changes.push({ path, changeType: "add" });
    }
  }
  for (const path of deleted) changes.push({ path, changeType: "delete" });
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function applyEdits(
  files: Map<string, string>,
  edits: FileEdits,
): Map<string, string> {
  const next = new Map(files);
  for (const [path, content] of Object.entries(edits)) {
    if (content === null) next.delete(noSlash(path));
    else next.set(noSlash(path), content);
  }
  return next;
}

export async function startFakeAzure(options: FakeAzureOptions = {}) {
  const org = options.org ?? "fake-org";
  let pat = options.pat ?? "fake-pat-" + randomBytes(8).toString("hex");
  const pageSize = options.pageSize ?? 3;
  // Who the PAT belongs to; comments the adapter posts are written by this identity.
  let apiIdentity: FakeIdentity = {
    uniqueName: "reviewer@example.com",
    displayName: "DiffBadger Reviewer",
  };
  // The one service principal sign-in knows, and the tokens it handed out.
  const servicePrincipal = {
    tenantId: randomUUID(),
    clientId: randomUUID(),
    clientSecret: "fake-secret-" + randomBytes(8).toString("hex"),
    secretExpired: false,
    inOrganization: true,
    identity: {
      uniqueName: "", // set below from the client ID, as Azure DevOps does
      displayName: "DiffBadger Service Principal",
    } as FakeIdentity,
    tokenSeconds: options.tokenSeconds ?? 3600,
    tokens: new Map<string, number>(), // token -> expiry (ms)
    signIns: 0,
  };
  servicePrincipal.identity.uniqueName = servicePrincipal.clientId;
  // Who is calling: the PAT owner or the service principal.
  const caller = new AsyncLocalStorage<FakeIdentity>();
  const callerIdentity = () => caller.getStore() ?? apiIdentity;

  const state = {
    projects: new Map<string, { id: string; name: string }>(),
    repos: new Map<string, FakeRepo>(),
    commits: new Map<string, Commit>(),
    pulls: new Map<number, FakePull>(),
    workItems: new Map<number, FakeWorkItem>(),
    subscriptions: new Map<string, FakeSubscription>(),
    notifications: [] as FakeNotification[],
    collectionId: randomUUID(),
    failDeliveries: false,
    // Every authorised request, as "METHOD /path?query".
    requests: [] as string[],
  };
  let nextPullId = 1;
  let nextNotificationId = 1;
  let baseUrl = "";

  // History

  function commit(parents: string[], files: Map<string, string>): string {
    const sha = newSha();
    state.commits.set(sha, { sha, parents, files, date: now() });
    return sha;
  }

  function getCommit(sha: string): Commit {
    const found = state.commits.get(sha);
    if (!found) throw new ApiError(404, `Commit ${sha} not found`);
    return found;
  }

  function ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const queue = [sha];
    while (queue.length) {
      const next = queue.shift()!;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(state.commits.get(next)?.parents ?? []));
    }
    return seen;
  }

  function mergeBase(a: string, b: string): string {
    const ofB = ancestors(b);
    const queue = [a];
    const seen = new Set<string>();
    while (queue.length) {
      const next = queue.shift()!;
      if (ofB.has(next)) return next;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(state.commits.get(next)?.parents ?? []));
    }
    return b;
  }

  function branchTip(repo: FakeRepo, branch: string): string {
    const sha = repo.branches.get(branch);
    if (!sha) throw new ApiError(404, `Branch ${branch} not found`);
    return sha;
  }

  // Resources in Azure DevOps shape

  function repoResource(repo: FakeRepo) {
    return {
      id: repo.id,
      name: repo.name,
      url: `${baseUrl}/${repo.project.id}/_apis/git/repositories/${repo.id}`,
      project: {
        id: repo.project.id,
        name: repo.project.name,
        state: "wellFormed",
      },
      defaultBranch: `refs/heads/${repo.defaultBranch}`,
      webUrl: `${baseUrl}/${encodeURIComponent(repo.project.name)}/_git/${encodeURIComponent(repo.name)}`,
    };
  }

  function pullResource(pull: FakePull) {
    const repo = state.repos.get(pull.repoId)!;
    const latest = pull.iterations.at(-1)!;
    return {
      repository: repoResource(repo),
      pullRequestId: pull.id,
      codeReviewId: pull.id,
      status: pull.status,
      createdBy: { ...pull.createdBy, id: randomUUID() },
      creationDate: pull.creationDate,
      closedDate: pull.closedDate,
      title: pull.title,
      description: pull.description,
      sourceRefName: `refs/heads/${pull.sourceBranch}`,
      targetRefName: `refs/heads/${pull.targetBranch}`,
      mergeStatus: "succeeded",
      isDraft: pull.isDraft,
      lastMergeSourceCommit: { commitId: latest.source },
      lastMergeTargetCommit: { commitId: latest.target },
      labels: pull.labels.map((l) => ({ ...l })),
      url: `${baseUrl}/${repo.project.id}/_apis/git/repositories/${repo.id}/pullRequests/${pull.id}`,
    };
  }

  function getPull(id: number): FakePull {
    const pull = state.pulls.get(id);
    if (!pull) throw new ApiError(404, `Pull request ${id} not found`);
    return pull;
  }

  function addIteration(pull: FakePull) {
    const repo = state.repos.get(pull.repoId)!;
    const source = branchTip(repo, pull.sourceBranch);
    const target = branchTip(repo, pull.targetBranch);
    pull.iterations.push({
      id: pull.iterations.length + 1,
      source,
      target,
      base: mergeBase(source, target),
      createdDate: now(),
    });
  }

  function maskedSubscription(s: FakeSubscription) {
    const { failures: _failures, ...rest } = s;
    const consumerInputs = { ...s.consumerInputs };
    if (consumerInputs.basicAuthPassword)
      consumerInputs.basicAuthPassword = MASK;
    return { ...rest, consumerInputs };
  }

  // Service hook deliveries

  async function deliver(
    sub: FakeSubscription,
    payload: unknown,
    isTest: boolean,
  ): Promise<FakeNotification> {
    let result: "succeeded" | "failed" = "failed";
    let errorMessage: string | undefined;
    if (state.failDeliveries) {
      errorMessage =
        "The remote server returned an error: (500) Internal Server Error.";
    } else {
      const auth = Buffer.from(
        `${sub.consumerInputs.basicAuthUsername ?? ""}:${sub.consumerInputs.basicAuthPassword ?? ""}`,
      ).toString("base64");
      try {
        const response = await fetch(sub.consumerInputs.url, {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            authorization: `Basic ${auth}`,
          },
          body: JSON.stringify(payload),
        });
        await response.arrayBuffer();
        if (response.ok) result = "succeeded";
        else
          errorMessage = `The remote server returned an error: (${response.status}).`;
      } catch {
        errorMessage = "Unable to connect to the remote server";
      }
    }
    const time = now();
    const notification: FakeNotification = {
      id: nextNotificationId++,
      subscriptionId: sub.id,
      eventType: sub.eventType,
      createdDate: time,
      modifiedDate: time,
      result,
      status: "completed",
      details: { errorMessage, event: payload },
    };
    state.notifications.push(notification);
    if (!isTest) {
      if (result === "succeeded") {
        sub.failures = 0;
        if (sub.status === "onProbation") sub.status = "enabled";
      } else {
        sub.failures++;
        sub.status =
          sub.failures >= FAILURES_BEFORE_DISABLE
            ? "disabledBySystem"
            : "onProbation";
      }
      sub.modifiedDate = time;
    }
    return notification;
  }

  async function emit(
    eventType: string,
    repo: FakeRepo,
    resource: unknown,
    text: string,
  ) {
    for (const sub of [...state.subscriptions.values()]) {
      if (sub.eventType !== eventType) continue;
      if (sub.status !== "enabled" && sub.status !== "onProbation") continue;
      if (
        sub.publisherInputs.repository &&
        sub.publisherInputs.repository !== repo.id
      )
        continue;
      if (
        sub.publisherInputs.projectId &&
        sub.publisherInputs.projectId !== repo.project.id
      )
        continue;
      const payload = {
        subscriptionId: sub.id,
        notificationId: nextNotificationId,
        id: randomUUID(),
        eventType,
        publisherId: "tfs",
        message: { text, html: text, markdown: text },
        detailedMessage: { text, html: text, markdown: text },
        resource,
        resourceVersion: "1.0",
        resourceContainers: {
          collection: { id: state.collectionId },
          account: { id: state.collectionId },
          project: { id: repo.project.id },
        },
        createdDate: now(),
      };
      await deliver(sub, payload, false);
    }
  }

  async function emitPull(pull: FakePull, eventType: string, text: string) {
    await emit(
      eventType,
      state.repos.get(pull.repoId)!,
      pullResource(pull),
      text,
    );
  }

  async function emitComment(pull: FakePull, comment: FakeComment) {
    const resource = {
      comment: {
        ...comment,
        _links: {
          self: {
            href: `https://example.test/pullRequests/${pull.id}/threads/${pull.threads.find((t) => t.comments.includes(comment))!.id}/comments/${comment.id}`,
          },
        },
      },
      pullRequest: pullResource(pull),
    };
    const text = `${comment.author.displayName} has commented on a pull request`;
    await emit(
      "ms.vss-code.git-pullrequest-comment-event",
      state.repos.get(pull.repoId)!,
      resource,
      text,
    );
  }

  function samplePayload(eventType: string) {
    const sampleRepo = {
      id: SAMPLE_REPO_ID,
      name: "Fabrikam",
      project: { id: ZERO_GUID, name: "Fabrikam" },
    };
    const pull = {
      repository: sampleRepo,
      pullRequestId: 1,
      status: "active",
      createdBy: {
        displayName: "Jamal Hartnett",
        uniqueName: "fabrikamfiber4@hotmail.com",
      },
      title: "my first pull request",
      sourceRefName: "refs/heads/mytopic",
      targetRefName: "refs/heads/master",
      isDraft: false,
      lastMergeSourceCommit: {
        commitId: "53d54ac915144006c2c9e90d2c7d3880920db49c",
      },
      lastMergeTargetCommit: {
        commitId: "a511f535b1ea495ee0c903badb68fbc83772c882",
      },
    };
    const isComment = eventType === "ms.vss-code.git-pullrequest-comment-event";
    return {
      subscriptionId: ZERO_GUID,
      notificationId: 1,
      id: randomUUID(),
      eventType,
      publisherId: "tfs",
      message: { text: "Jamal Hartnett created a new pull request" },
      resource: isComment
        ? {
            comment: {
              id: 2,
              content: "Sample comment",
              author: pull.createdBy,
            },
            pullRequest: pull,
          }
        : pull,
      resourceVersion: "1.0",
      resourceContainers: {
        collection: { id: ZERO_GUID },
        account: { id: ZERO_GUID },
        project: { id: ZERO_GUID },
      },
      createdDate: now(),
    };
  }

  // Line numbers on the new side that fall inside the pull request's diff hunks.
  function commentableLines(pull: FakePull, path: string): Set<number> {
    const latest = pull.iterations.at(-1)!;
    const before = getCommit(latest.base).files;
    const after = getCommit(latest.source).files;
    const lines = new Set<number>();
    const change = compareFiles(before, after).find((c) => c.path === path);
    if (!change || change.changeType === "delete") return lines;
    const oldText = before.get(change.originalPath ?? path) ?? "";
    const patch = structuredPatch(
      "a",
      "b",
      oldText,
      after.get(path) ?? "",
      undefined,
      undefined,
      { context: 3 },
    );
    for (const h of patch.hunks)
      for (let i = 0; i < h.newLines; i++) lines.add(h.newStart + i);
    return lines;
  }

  function addThread(
    pull: FakePull,
    input: {
      content: string;
      author: FakeIdentity;
      status?: string;
      threadContext?: FakeThread["threadContext"];
    },
  ) {
    const time = now();
    const comment: FakeComment = {
      id: 1,
      parentCommentId: 0,
      content: input.content,
      author: input.author,
      commentType: 1,
      publishedDate: time,
      lastUpdatedDate: time,
      isDeleted: false,
    };
    const thread: FakeThread = {
      id: pull.threads.length + 1,
      status: input.status ?? "active",
      threadContext: input.threadContext,
      comments: [comment],
      isDeleted: false,
      publishedDate: time,
    };
    pull.threads.push(thread);
    return { thread, comment };
  }

  // HTTP routing

  function findRepo(projectKey: string, repoKey: string): FakeRepo {
    const p = projectKey.toLowerCase();
    const r = repoKey.toLowerCase();
    for (const repo of state.repos.values()) {
      const projectMatches =
        repo.project.id === p || repo.project.name.toLowerCase() === p;
      if (projectMatches && (repo.id === r || repo.name.toLowerCase() === r))
        return repo;
    }
    throw new ApiError(404, `Repository ${repoKey} not found`);
  }

  function resolveVersion(repo: FakeRepo, query: URLSearchParams): Commit {
    const version =
      query.get("versionDescriptor.version") ?? repo.defaultBranch;
    const type = query.get("versionDescriptor.versionType") ?? "branch";
    if (type === "commit") return getCommit(version);
    return getCommit(branchTip(repo, version.replace(/^refs\/heads\//, "")));
  }

  function itemsResponse(repo: FakeRepo, query: URLSearchParams) {
    const version = resolveVersion(repo, query);
    const path = query.get("path");
    if (path) {
      const key = noSlash(path);
      const content = version.files.get(key);
      if (content === undefined)
        throw new ApiError(
          404,
          `TF401174: The item '${path}' could not be found`,
        );
      const binary = content.includes("\0");
      return {
        objectId: blobId(content),
        gitObjectType: "blob",
        commitId: version.sha,
        path: "/" + key,
        content: binary ? Buffer.from(content).toString("base64") : content,
        contentMetadata: { isBinary: binary, encoding: binary ? -1 : 65001 },
      };
    }
    const folders = new Set<string>();
    const value: Record<string, unknown>[] = [
      {
        path: "/",
        isFolder: true,
        gitObjectType: "tree",
        commitId: version.sha,
      },
    ];
    for (const filePath of [...version.files.keys()].sort()) {
      for (
        let folder = parentFolder(filePath);
        folder && !folders.has(folder);
        folder = parentFolder(folder)
      ) {
        folders.add(folder);
        value.push({
          path: "/" + folder,
          isFolder: true,
          gitObjectType: "tree",
          commitId: version.sha,
        });
      }
      value.push({
        path: "/" + filePath,
        gitObjectType: "blob",
        objectId: blobId(version.files.get(filePath)!),
        commitId: version.sha,
      });
    }
    return { count: value.length, value };
  }

  function paged<T>(items: T[], query: URLSearchParams) {
    const top = Math.min(Number(query.get("$top") ?? pageSize), pageSize);
    const skip = Number(query.get("$skip") ?? 0);
    const page = items.slice(skip, skip + top);
    const more = skip + page.length < items.length;
    return {
      page,
      more,
      nextSkip: more ? skip + page.length : 0,
      nextTop: more ? top : 0,
    };
  }

  function iterationChanges(
    pull: FakePull,
    iterationId: number,
    query: URLSearchParams,
  ) {
    const iteration = pull.iterations.find((i) => i.id === iterationId);
    if (!iteration)
      throw new ApiError(404, `Iteration ${iterationId} not found`);
    const before = getCommit(iteration.base).files;
    const after = getCommit(iteration.source).files;
    const entries: Record<string, unknown>[] = [];
    const newFolders = new Set<string>();
    let changeId = 1;
    for (const change of compareFiles(before, after)) {
      const folder = parentFolder(change.path);
      if (
        change.changeType === "add" &&
        folder &&
        !folderExists(before, folder) &&
        !newFolders.has(folder)
      ) {
        newFolders.add(folder);
        entries.push({
          changeTrackingId: changeId,
          changeId: changeId++,
          item: { path: "/" + folder, isFolder: true, gitObjectType: "tree" },
          changeType: "add",
        });
      }
      entries.push({
        changeTrackingId: changeId,
        changeId: changeId++,
        item: {
          path: "/" + change.path,
          objectId: after.has(change.path)
            ? blobId(after.get(change.path)!)
            : undefined,
          gitObjectType: "blob",
        },
        changeType: change.changeType,
        ...(change.originalPath
          ? { originalPath: "/" + change.originalPath }
          : {}),
      });
    }
    const { page, nextSkip, nextTop } = paged(entries, query);
    return { changeEntries: page, nextSkip, nextTop };
  }

  function commitDiff(repo: FakeRepo, query: URLSearchParams) {
    const base = getCommit(query.get("baseVersion") ?? "");
    const target = getCommit(query.get("targetVersion") ?? "");
    const ofBase = ancestors(base.sha);
    const ofTarget = ancestors(target.sha);
    const behindCount = [...ofBase].filter((s) => !ofTarget.has(s)).length;
    const aheadCount = [...ofTarget].filter((s) => !ofBase.has(s)).length;
    const changes = compareFiles(base.files, target.files).map((c) => ({
      item: { path: "/" + c.path, gitObjectType: "blob" },
      changeType: c.changeType,
      ...(c.originalPath ? { sourceServerItem: "/" + c.originalPath } : {}),
    }));
    const { page, more } = paged(changes, query);
    return {
      aheadCount,
      behindCount,
      commonCommit: mergeBase(target.sha, base.sha),
      baseCommit: base.sha,
      targetCommit: target.sha,
      allChangesIncluded: !more,
      changes: page,
      repositoryId: repo.id,
    };
  }

  async function postThread(pull: FakePull, body: Record<string, unknown>) {
    const comments = body.comments as { content?: string }[] | undefined;
    if (!comments?.length || typeof comments[0].content !== "string")
      throw new ApiError(400, "A thread needs a comment");
    const context = body.threadContext as
      FakeThread["threadContext"] | undefined;
    if (context) {
      const path = noSlash(context.filePath ?? "");
      const line = context.rightFileStart?.line ?? 0;
      if (!commentableLines(pull, path).has(line)) {
        throw new ApiError(
          400,
          `Line ${line} of ${path} is not part of the pull request diff`,
        );
      }
    }
    const { thread, comment } = addThread(pull, {
      content: comments[0].content,
      author: callerIdentity(),
      status: typeof body.status === "string" ? body.status : "active",
      threadContext: context,
    });
    await emitComment(pull, comment);
    return thread;
  }

  async function route(
    method: string,
    segments: string[],
    query: URLSearchParams,
    body: Record<string, unknown>,
  ): Promise<[number, unknown]> {
    const lower = segments.map((s) => s.toLowerCase());
    const is = (...parts: string[]) =>
      parts.every((p, i) => p === "*" || lower[i] === p) &&
      lower.length === parts.length;

    if (method === "GET" && is("*", "_apis", "wit", "workitems", "*")) {
      const item = state.workItems.get(Number(segments[4]));
      if (!item) throw new ApiError(404, `Work item ${segments[4]} not found`);
      const fields: Record<string, string> = {
        "System.TeamProject": item.project,
        "System.Title": item.title,
      };
      if (item.description) fields["System.Description"] = item.description;
      if (item.acceptanceCriteria)
        fields["Microsoft.VSTS.Common.AcceptanceCriteria"] =
          item.acceptanceCriteria;
      return [200, { id: item.id, fields }];
    }
    if (method === "GET" && is("_apis", "git", "repositories")) {
      const value = [...state.repos.values()].map(repoResource);
      return [200, { count: value.length, value }];
    }

    if (lower[0] === "_apis" && lower[1] === "hooks")
      return hooksRoute(method, lower, segments, query, body);

    if (
      lower[1] !== "_apis" ||
      lower[2] !== "git" ||
      lower[3] !== "repositories" ||
      !segments[4]
    ) {
      throw new ApiError(404, "Unknown resource");
    }
    const repo = findRepo(segments[0], segments[4]);
    const rest = lower.slice(5);
    const restIs = (...parts: string[]) =>
      parts.length === rest.length &&
      parts.every((p, i) => p === "*" || rest[i] === p);

    if (method === "GET" && rest.length === 0) return [200, repoResource(repo)];
    if (method === "GET" && restIs("items"))
      return [200, itemsResponse(repo, query)];
    if (method === "GET" && restIs("diffs", "commits"))
      return [200, commitDiff(repo, query)];
    if (method === "GET" && restIs("refs")) {
      const filter = query.get("filter") ?? "";
      const value = [...repo.branches.entries()]
        .map(([name, objectId]) => ({ name: `refs/heads/${name}`, objectId }))
        .filter((r) => r.name.startsWith(`refs/${filter}`));
      return [200, { count: value.length, value }];
    }
    if (method === "GET" && restIs("pullrequests")) {
      const status = query.get("searchCriteria.status") ?? "active";
      const all = [...state.pulls.values()]
        .filter(
          (p) =>
            p.repoId === repo.id && (status === "all" || p.status === status),
        )
        .sort((a, b) => b.id - a.id);
      const top = Number(query.get("$top") ?? 101);
      const skip = Number(query.get("$skip") ?? 0);
      const value = all.slice(skip, skip + top).map(pullResource);
      return [200, { count: value.length, value }];
    }
    if (rest[0] !== "pullrequests" || !rest[1])
      throw new ApiError(404, "Unknown resource");
    const pull = getPull(Number(rest[1]));
    if (pull.repoId !== repo.id)
      throw new ApiError(404, "Pull request not in this repository");

    if (method === "GET" && restIs("pullrequests", "*", "workitems")) {
      const value = pull.workItems.map((id) => ({ id: String(id) }));
      return [200, { count: value.length, value }];
    }
    if (method === "GET" && restIs("pullrequests", "*"))
      return [200, pullResource(pull)];
    if (method === "GET" && restIs("pullrequests", "*", "iterations")) {
      const value = pull.iterations.map((i) => ({
        id: i.id,
        sourceRefCommit: { commitId: i.source },
        targetRefCommit: { commitId: i.target },
        commonRefCommit: { commitId: i.base },
        createdDate: i.createdDate,
      }));
      return [200, { count: value.length, value }];
    }
    if (
      method === "GET" &&
      restIs("pullrequests", "*", "iterations", "*", "changes")
    ) {
      return [200, iterationChanges(pull, Number(rest[3]), query)];
    }
    if (method === "GET" && restIs("pullrequests", "*", "threads")) {
      return [200, { count: pull.threads.length, value: pull.threads }];
    }
    if (method === "GET" && restIs("pullrequests", "*", "threads", "*")) {
      const thread = pull.threads.find((t) => t.id === Number(rest[3]));
      if (!thread) throw new ApiError(404, "Thread not found");
      return [200, thread];
    }
    if (method === "POST" && restIs("pullrequests", "*", "threads"))
      return [200, await postThread(pull, body)];
    if (
      method === "PATCH" &&
      restIs("pullrequests", "*", "threads", "*", "comments", "*")
    ) {
      const thread = pull.threads.find(
        (t) => t.id === Number(rest[3]) && !t.isDeleted,
      );
      const comment = thread?.comments.find(
        (c) => c.id === Number(rest[5]) && !c.isDeleted,
      );
      if (!comment) throw new ApiError(404, "Comment not found");
      // As in Azure DevOps, only a comment's author may edit it.
      if (comment.author.uniqueName !== callerIdentity().uniqueName)
        throw new ApiError(403, "Only the author can edit this comment");
      if (typeof body.content !== "string")
        throw new ApiError(400, "content is required");
      comment.content = body.content;
      comment.lastUpdatedDate = now();
      return [200, comment];
    }
    throw new ApiError(404, "Unknown resource");
  }

  async function hooksRoute(
    method: string,
    lower: string[],
    segments: string[],
    query: URLSearchParams,
    body: Record<string, unknown>,
  ): Promise<[number, unknown]> {
    if (
      lower[2] === "testnotifications" &&
      lower.length === 3 &&
      method === "POST"
    ) {
      const sub = state.subscriptions.get(String(body.subscriptionId ?? ""));
      if (!sub) throw new ApiError(404, "Subscription not found");
      const notification = await deliver(
        sub,
        samplePayload(sub.eventType),
        true,
      );
      return [200, notification];
    }
    if (lower[2] !== "subscriptions")
      throw new ApiError(404, "Unknown resource");
    if (lower.length === 3) {
      if (method === "GET") {
        const value = [...state.subscriptions.values()].map(maskedSubscription);
        return [200, { count: value.length, value }];
      }
      if (method === "POST")
        return [200, maskedSubscription(createSubscription(body))];
    }
    const sub = state.subscriptions.get(segments[3]);
    if (!sub) throw new ApiError(404, "Subscription not found");
    if (lower.length === 4) {
      if (method === "GET") return [200, maskedSubscription(sub)];
      if (method === "DELETE") {
        state.subscriptions.delete(sub.id);
        return [204, undefined];
      }
      if (method === "PUT")
        return [200, maskedSubscription(replaceSubscription(sub, body))];
    }
    if (lower[4] === "notifications" && method === "GET") {
      const mine = state.notifications
        .filter((n) => n.subscriptionId === sub.id)
        .sort((a, b) => b.id - a.id);
      if (lower.length === 5) {
        const value = mine.slice(0, Number(query.get("maxResults") ?? 100));
        return [200, { count: value.length, value }];
      }
      const one = mine.find((n) => n.id === Number(segments[5]));
      if (!one) throw new ApiError(404, "Notification not found");
      return [200, one];
    }
    throw new ApiError(404, "Unknown resource");
  }

  function validateSubscription(body: Record<string, unknown>) {
    const eventType = String(body.eventType ?? "");
    if (
      body.publisherId !== "tfs" ||
      body.consumerId !== "webHooks" ||
      body.consumerActionId !== "httpRequest" ||
      !HOOK_EVENTS.has(eventType)
    ) {
      throw new ApiError(400, "Unsupported subscription");
    }
    const consumerInputs = (body.consumerInputs ?? {}) as Record<
      string,
      string
    >;
    if (!consumerInputs.url)
      throw new ApiError(400, "consumerInputs.url is required");
    return {
      eventType,
      consumerInputs,
      publisherInputs: (body.publisherInputs ?? {}) as Record<string, string>,
    };
  }

  function createSubscription(body: Record<string, unknown>): FakeSubscription {
    const { eventType, consumerInputs, publisherInputs } =
      validateSubscription(body);
    const time = now();
    const sub: FakeSubscription = {
      id: randomUUID(),
      status: "enabled",
      eventType,
      publisherId: "tfs",
      consumerId: "webHooks",
      consumerActionId: "httpRequest",
      resourceVersion: String(body.resourceVersion ?? "1.0"),
      publisherInputs: { ...publisherInputs },
      consumerInputs: { ...consumerInputs },
      createdDate: time,
      modifiedDate: time,
      failures: 0,
    };
    state.subscriptions.set(sub.id, sub);
    return sub;
  }

  function replaceSubscription(
    sub: FakeSubscription,
    body: Record<string, unknown>,
  ): FakeSubscription {
    const { eventType, consumerInputs, publisherInputs } =
      validateSubscription(body);
    // Like the real service, the masked password means "keep the stored one".
    const password =
      consumerInputs.basicAuthPassword === MASK
        ? sub.consumerInputs.basicAuthPassword
        : consumerInputs.basicAuthPassword;
    sub.eventType = eventType;
    sub.publisherInputs = { ...publisherInputs };
    sub.consumerInputs = {
      ...consumerInputs,
      basicAuthPassword: password ?? "",
    };
    if (typeof body.status === "string") sub.status = body.status;
    if (sub.status === "enabled") sub.failures = 0;
    sub.modifiedDate = now();
    return sub;
  }

  // The identity a request authenticates as, or null when it is refused.
  function authorized(req: IncomingMessage): FakeIdentity | null {
    const header = req.headers.authorization ?? "";
    if (header.startsWith("Bearer ")) {
      const expires = servicePrincipal.tokens.get(header.slice(7));
      return expires !== undefined &&
        expires > Date.now() &&
        servicePrincipal.inOrganization
        ? servicePrincipal.identity
        : null;
    }
    if (!header.startsWith("Basic ")) return null;
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    return decoded.slice(decoded.indexOf(":") + 1) === pat ? apiIdentity : null;
  }

  // Microsoft sign-in's client credentials token endpoint, with its error shape.
  function signIn(tenant: string, form: URLSearchParams): [number, unknown] {
    const fail = (status: number, error: string, code: number, text: string) =>
      [
        status,
        {
          error,
          error_description: `AADSTS${code}: ${text}\r\nTrace ID: ${randomUUID()}\r\nCorrelation ID: ${randomUUID()}`,
          error_codes: [code],
        },
      ] as [number, unknown];
    if (tenant !== servicePrincipal.tenantId)
      return fail(
        400,
        "invalid_tenant",
        90002,
        `Tenant '${tenant}' not found.`,
      );
    if (form.get("grant_type") !== "client_credentials")
      return fail(
        400,
        "unsupported_grant_type",
        70003,
        "Unsupported grant type.",
      );
    if (form.get("scope") !== `${DEVOPS_RESOURCE}/.default`)
      return fail(
        400,
        "invalid_scope",
        70011,
        "The provided scope is not valid.",
      );
    if (form.get("client_id") !== servicePrincipal.clientId)
      return fail(
        400,
        "unauthorized_client",
        700016,
        `Application with identifier '${form.get("client_id")}' was not found in the directory.`,
      );
    if (form.get("client_secret") !== servicePrincipal.clientSecret)
      return fail(
        401,
        "invalid_client",
        7000215,
        "Invalid client secret provided.",
      );
    if (servicePrincipal.secretExpired)
      return fail(
        401,
        "invalid_client",
        7000222,
        "The provided client secret keys are expired.",
      );
    servicePrincipal.signIns++;
    const token = "fake-token-" + randomBytes(12).toString("hex");
    servicePrincipal.tokens.set(
      token,
      Date.now() + servicePrincipal.tokenSeconds * 1000,
    );
    return [
      200,
      {
        token_type: "Bearer",
        expires_in: servicePrincipal.tokenSeconds,
        ext_expires_in: servicePrincipal.tokenSeconds,
        access_token: token,
      },
    ];
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const send = (status: number, payload: unknown) => {
      if (payload === undefined) {
        res.writeHead(status).end();
        return;
      }
      res
        .writeHead(status, {
          "content-type": "application/json; charset=utf-8",
        })
        .end(JSON.stringify(payload));
    };
    try {
      const signInPath = /^\/_login\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(
        new URL(req.url ?? "/", "http://fake").pathname,
      );
      if (signInPath && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const [status, payload] = signIn(
          decodeURIComponent(signInPath[1]),
          new URLSearchParams(Buffer.concat(chunks).toString("utf8")),
        );
        send(status, payload);
        return;
      }
      const identity = authorized(req);
      if (!identity) {
        // A rejected bearer token gets a plain 401; a bad PAT, the sign-in page.
        if ((req.headers.authorization ?? "").startsWith("Bearer ")) {
          send(401, {
            message:
              "TF400813: The user is not authorized to access this resource.",
          });
          return;
        }
        res
          .writeHead(203, { "content-type": "text/html; charset=utf-8" })
          .end(SIGN_IN_PAGE);
        return;
      }
      await caller.run(identity, () => serve(req, send));
    } catch (error) {
      if (error instanceof ApiError)
        send(error.status, { message: error.message });
      else
        send(500, {
          message: error instanceof Error ? error.message : "Internal error",
        });
    }
  }

  async function serve(
    req: IncomingMessage,
    send: (status: number, payload: unknown) => void,
  ) {
    const url = new URL(req.url ?? "/", "http://fake");
    state.requests.push(`${req.method ?? "GET"} ${url.pathname}${url.search}`);
    const segments = url.pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    if (segments[0] !== org) throw new ApiError(404, "Unknown organization");
    if (url.searchParams.get("api-version") !== "7.1")
      throw new ApiError(400, "This fake requires api-version=7.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    const [status, payload] = await route(
      req.method ?? "GET",
      segments.slice(1),
      url.searchParams,
      body,
    );
    send(status, payload);
  }

  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}/${org}`;

  // Controls that seed and drive the fake

  function createRepo(input: {
    project: string;
    name: string;
    defaultBranch?: string;
    files?: FileEdits;
  }): FakeRepo {
    let project = state.projects.get(input.project);
    if (!project) {
      project = { id: randomUUID(), name: input.project };
      state.projects.set(input.project, project);
    }
    const defaultBranch = input.defaultBranch ?? "main";
    const sha = commit([], applyEdits(new Map(), input.files ?? {}));
    const repo: FakeRepo = {
      id: randomUUID(),
      name: input.name,
      project,
      defaultBranch,
      branches: new Map([[defaultBranch, sha]]),
    };
    state.repos.set(repo.id, repo);
    return repo;
  }

  function setFile(
    repoId: string,
    branch: string,
    path: string,
    content: string | null,
  ): string {
    const repo = state.repos.get(repoId);
    if (!repo) throw new Error(`No repository ${repoId}`);
    const parent = branchTip(repo, branch);
    const sha = commit(
      [parent],
      applyEdits(getCommit(parent).files, { [path]: content }),
    );
    repo.branches.set(branch, sha);
    return sha;
  }

  async function openPull(input: {
    repo: string;
    title: string;
    description?: string;
    author?: FakeIdentity;
    sourceBranch: string;
    targetBranch?: string;
    isDraft?: boolean;
    labels?: string[];
    files?: FileEdits;
    createdAt?: string;
    workItems?: number[];
  }): Promise<number> {
    const repo = state.repos.get(input.repo);
    if (!repo) throw new Error(`No repository ${input.repo}`);
    const targetBranch = input.targetBranch ?? repo.defaultBranch;
    const start =
      repo.branches.get(input.sourceBranch) ?? branchTip(repo, targetBranch);
    const sha = input.files
      ? commit([start], applyEdits(getCommit(start).files, input.files))
      : start;
    repo.branches.set(input.sourceBranch, sha);
    const pull: FakePull = {
      id: nextPullId++,
      repoId: repo.id,
      title: input.title,
      description: input.description ?? "",
      createdBy: input.author ?? {
        uniqueName: "dev@example.com",
        displayName: "Dev Person",
      },
      creationDate: input.createdAt ?? now(),
      isDraft: input.isDraft ?? false,
      labels: (input.labels ?? []).map((name) => ({
        id: randomUUID(),
        name,
        active: true,
      })),
      sourceBranch: input.sourceBranch,
      targetBranch,
      status: "active",
      iterations: [],
      threads: [],
      workItems: [...(input.workItems ?? [])],
    };
    state.pulls.set(pull.id, pull);
    addIteration(pull);
    await emitPull(
      pull,
      "git.pullrequest.created",
      `${pull.createdBy.displayName} created a new pull request`,
    );
    return pull.id;
  }

  // New commits on the source branch. force replaces the history since the
  // pull request's first merge base, so the old head is no longer an ancestor.
  async function push(
    prId: number,
    input: { files: FileEdits; force?: boolean; by?: FakeIdentity },
  ): Promise<string> {
    const pull = getPull(prId);
    const repo = state.repos.get(pull.repoId)!;
    const head = branchTip(repo, pull.sourceBranch);
    const parent = input.force ? pull.iterations[0].base : head;
    const sha = commit(
      [parent],
      applyEdits(getCommit(head).files, input.files),
    );
    repo.branches.set(pull.sourceBranch, sha);
    addIteration(pull);
    const who = input.by ?? pull.createdBy;
    await emitPull(
      pull,
      "git.pullrequest.updated",
      `${who.displayName} updated the source branch of pull request ${pull.id} (${pull.title})`,
    );
    return sha;
  }

  // "Update branch": merges the target branch into the source branch,
  // bringing in what changed there since the merge base.
  async function mergeTarget(prId: number): Promise<string> {
    const pull = getPull(prId);
    const repo = state.repos.get(pull.repoId)!;
    const head = branchTip(repo, pull.sourceBranch);
    const target = branchTip(repo, pull.targetBranch);
    const common = getCommit(mergeBase(head, target)).files;
    const theirs = getCommit(target).files;
    const files = new Map(getCommit(head).files);
    for (const change of compareFiles(common, theirs)) {
      if (change.originalPath) files.delete(change.originalPath);
      const content = theirs.get(change.path);
      if (content === undefined) files.delete(change.path);
      else files.set(change.path, content);
    }
    const sha = commit([head, target], files);
    repo.branches.set(pull.sourceBranch, sha);
    addIteration(pull);
    await emitPull(
      pull,
      "git.pullrequest.updated",
      `${pull.createdBy.displayName} updated the source branch of pull request ${pull.id} (${pull.title})`,
    );
    return sha;
  }

  function addWorkItem(item: FakeWorkItem) {
    state.workItems.set(item.id, { ...item });
  }

  // Replaces the PAT, as when the admin pastes a new token, optionally one
  // that belongs to someone else. The old token stops working. Returns the new one.
  function rotateToken(identity?: FakeIdentity): string {
    pat = "fake-pat-" + randomBytes(8).toString("hex");
    if (identity) apiIdentity = identity;
    return pat;
  }

  async function publishDraft(prId: number) {
    const pull = getPull(prId);
    pull.isDraft = false;
    await emitPull(
      pull,
      "git.pullrequest.updated",
      `${pull.createdBy.displayName} published pull request ${pull.id} (${pull.title})`,
    );
  }

  function addLabel(prId: number, name: string) {
    const pull = getPull(prId);
    const existing = pull.labels.find((l) => l.name === name);
    if (existing) existing.active = true;
    else pull.labels.push({ id: randomUUID(), name, active: true });
  }

  function removeLabel(prId: number, name: string) {
    const label = getPull(prId).labels.find((l) => l.name === name);
    if (label) label.active = false;
  }

  async function comment(prId: number, author: FakeIdentity, content: string) {
    const pull = getPull(prId);
    const { thread, comment: added } = addThread(pull, { content, author });
    await emitComment(pull, added);
    return { threadId: thread.id, commentId: added.id };
  }

  async function complete(prId: number) {
    const pull = getPull(prId);
    const repo = state.repos.get(pull.repoId)!;
    const head = branchTip(repo, pull.sourceBranch);
    const target = branchTip(repo, pull.targetBranch);
    repo.branches.set(
      pull.targetBranch,
      commit([target, head], new Map(getCommit(head).files)),
    );
    pull.status = "completed";
    pull.closedDate = now();
    await emitPull(
      pull,
      "git.pullrequest.updated",
      `${pull.createdBy.displayName} completed pull request ${pull.id} (${pull.title})`,
    );
  }

  async function abandon(prId: number) {
    const pull = getPull(prId);
    pull.status = "abandoned";
    pull.closedDate = now();
    await emitPull(
      pull,
      "git.pullrequest.updated",
      `${pull.createdBy.displayName} abandoned pull request ${pull.id} (${pull.title})`,
    );
  }

  function failDeliveries(on: boolean) {
    state.failDeliveries = on;
  }

  // Service principal controls: what an admin or Microsoft would change.
  const sp = {
    get tenantId() {
      return servicePrincipal.tenantId;
    },
    get clientId() {
      return servicePrincipal.clientId;
    },
    get clientSecret() {
      return servicePrincipal.clientSecret;
    },
    identity: servicePrincipal.identity,
    // How many tokens sign-in has issued.
    get signIns() {
      return servicePrincipal.signIns;
    },
    // Every issued token stops working, as after a revocation.
    revokeTokens: () => servicePrincipal.tokens.clear(),
    expireSecret: () => {
      servicePrincipal.secretExpired = true;
    },
    // A new client secret; the old one stops working.
    rotateSecret: () => {
      servicePrincipal.clientSecret =
        "fake-secret-" + randomBytes(8).toString("hex");
      servicePrincipal.secretExpired = false;
      return servicePrincipal.clientSecret;
    },
    setInOrganization: (on: boolean) => {
      servicePrincipal.inOrganization = on;
    },
  };

  return {
    orgUrl: baseUrl,
    loginUrl: `http://127.0.0.1:${port}/_login`,
    servicePrincipal: sp,
    get pat() {
      return pat;
    },
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    createRepo,
    setFile,
    openPull,
    push,
    mergeTarget,
    addWorkItem,
    rotateToken,
    publishDraft,
    addLabel,
    removeLabel,
    comment,
    async replyToThread(
      pr: number,
      thread: FakeThread,
      author: FakeIdentity,
      content: string,
    ) {
      const reply = {
        ...thread.comments[0],
        author,
        content,
        parentCommentId: 1,
        id: thread.comments.length + 1,
        publishedDate: now(),
      };
      thread.comments.push(reply);
      await emitComment(getPull(pr), reply);
      return reply;
    },
    complete,
    abandon,
    failDeliveries,
    pull: getPull,
    head: (prId: number) => getPull(prId).iterations.at(-1)!.source,
    threads: (prId: number) => getPull(prId).threads,
    subscriptions: () => [...state.subscriptions.values()],
  };
}
