// The review service: turns host events into jobs, runs reviews, polls for
// missed events and keeps webhook health current. Runs in the API process.
// Comment commands, polling and answers to questions live in commands.ts,
// polling.ts and answer.ts.
import { randomUUID } from "node:crypto";
import { VERSION, type Config } from "./config.ts";
import type { Store, Job, JobKind } from "./db.ts";
import type { Sealer } from "./secrets.ts";
import type { HostClient, HostEvent, RepoRef } from "./hosts/types.ts";
import { githubApprover } from "../shared/triggers.ts";
import { createGitHubClient } from "./hosts/github.ts";
import { createAzureClient } from "./hosts/azure.ts";
import type { AzureCredential } from "./hosts/azureAuth.ts";
import {
  SETTINGS_FILE,
  type PostedComments,
  type Prices,
  type Repository,
  type Review,
  type SettingsFile,
  type Update,
} from "../shared/types.ts";
import { parseSettingsFile } from "./settingsFile.ts";
import { fetchPriceList } from "./prices.ts";
import { fetchLatestRelease, isNewer, releaseUrl } from "./updates.ts";
import { admit, ASKED } from "./gates.ts";
import { checkPull } from "./pullCheck.ts";
import {
  changedDirs,
  dirOf,
  importsOf,
  MAX_IMPORT_DEPTH,
  nestableNames,
  resolveSources,
  type Files,
} from "../shared/prompt.ts";
import { listModels, type ModelRoute } from "./models.ts";
import {
  inlineComments,
  postedInline,
  placeFindings,
  renderSummary,
  findingKey,
} from "./review.ts";
import { validateFixes } from "./insights.ts";
import { reviewer, usageCost } from "./routing.ts";
import { analyze } from "./analysis.ts";
import { reviewTimer, Superseded } from "./metrics.ts";
import { revisionCache, type Revision } from "./revisionCache.ts";
import { evidenceReader } from "./evidence.ts";
import { reconcile } from "./continuity.ts";
import { handleComment } from "./commands.ts";
import { createPolling } from "./polling.ts";
import { answerQuestion } from "./answer.ts";
import {
  errorText,
  isRetryable,
  mayPublish,
  stillCurrent,
  type Log,
  type ServiceContext,
  type StoredRepo,
} from "./context.ts";

export { errorText };

type GitHubConnectionConfig = {
  kind: "github";
  appId: string;
  slug: string;
  privateKey: string;
  webhookSecret: string;
  owner?: string;
};
type AzureConnectionConfig = {
  kind: "azure";
  orgUrl: string;
  credential: AzureCredential;
};
export type ConnectionConfig = GitHubConnectionConfig | AzureConnectionConfig;

// Azure DevOps connections saved before service principals existed hold a
// bare `pat`; they read as a PAT credential.
export function readConnectionConfig(json: string): ConnectionConfig {
  const cfg = JSON.parse(json) as ConnectionConfig & { pat?: string };
  if (cfg.kind === "azure" && !cfg.credential)
    return {
      kind: "azure",
      orgUrl: cfg.orgUrl,
      credential: { kind: "pat", pat: cfg.pat ?? "" },
    };
  return cfg;
}

const MAX_ATTEMPTS = 3;
// The settings file is read again at most this often, unless asked for.
const SETTINGS_FILE_TTL_MS = 60_000;
// How often each key's model list is refreshed from its provider.
const MODEL_SYNC_MS = 6 * 60 * 60_000;
// How often prices are pulled from the price list.
const PRICE_SYNC_MS = 24 * 60 * 60_000;
// How often the latest release is looked up.
const UPDATE_CHECK_MS = 24 * 60 * 60_000;

export function createService(opts: {
  store: Store;
  config: Config;
  sealer: Sealer;
  log?: Log;
}) {
  const { store, config, sealer } = opts;
  const log: Log = opts.log ?? (() => {});
  const caches = new WeakMap<HostClient, ReturnType<typeof revisionCache>>();
  const clients = new Map<string, HostClient>();

  // After switching between webhooks and polling, what the other mode kept is
  // stale: polling starts over (so old comments are not replayed) and hook
  // health is unknown until the new mode reports.
  const mode = config.webhooks ? "webhooks" : "polling";
  if ((store.getMeta("delivery_mode") ?? "webhooks") !== mode) {
    if (mode === "polling") {
      store.deleteMetaWithPrefix("poll:");
      store.forgetSeen();
    }
    for (const r of store.repos())
      store.updateRepo(r.id, { hook: { status: "unknown" } });
    store.setMeta("delivery_mode", mode);
  }

  function connectionConfig(connectionId: string): ConnectionConfig {
    const c = store.connection(connectionId);
    if (!c) throw Error("The code host connection was removed");
    return readConnectionConfig(sealer.open(c.configSealed));
  }

  function clientFor(connectionId: string): HostClient {
    const cached = clients.get(connectionId);
    if (cached) return cached;
    const cfg = connectionConfig(connectionId);
    const client =
      cfg.kind === "github"
        ? createGitHubClient({
            connectionId,
            appId: cfg.appId,
            slug: cfg.slug,
            privateKey: cfg.privateKey,
            apiUrl: config.githubApiUrl,
          })
        : createAzureClient({
            connectionId,
            orgUrl: cfg.orgUrl,
            credential: cfg.credential,
            loginUrl: config.azureLoginUrl,
            // Stays the same when the credential is replaced, so earlier
            // comments are still recognised.
            markerKey: sealer.derive(`azure-marker:${connectionId}`),
            hookBase: config.publicUrl,
          });
    clients.set(connectionId, client);
    return client;
  }

  const forget = (connectionId: string) => clients.delete(connectionId);

  const refFor = (repo: StoredRepo): RepoRef => ({
    connectionId: repo.connectionId,
    externalId: repo.externalId,
    name: repo.name,
    defaultBranch: repo.defaultBranch,
    extra: repo.extra,
    beforeComment() {
      if (!mayPublish(store, repo))
        throw Error("Publication stopped for this repository");
    },
  });

  function routeFor(repo: Pick<Repository, "providerId">): ModelRoute | null {
    const p = store.provider(repo.providerId);
    if (!p) return null;
    return { kind: p.kind, key: sealer.open(p.keySealed), baseUrl: p.baseUrl };
  }

  // Webhook URLs the hosts call: one per GitHub App connection, one per Azure
  // DevOps repository.
  const githubHookUrl = (connectionId: string) =>
    `${config.publicUrl}/hooks/github/${connectionId}`;
  const hookUrl = (repo: { id: string; host: string; connectionId: string }) =>
    repo.host === "GitHub"
      ? githubHookUrl(repo.connectionId)
      : `${config.publicUrl}/hooks/azure/${repo.id}`;

  // ---------- settings file ----------

  // The last read of each repository's settings file is kept in meta, so a
  // restart keeps the file's settings in force before the next read.
  const fileKey = (repoId: string) => `settings-file:${repoId}`;
  const fileReads = new Map<
    string,
    { at: number; pending: Promise<SettingsFile> }
  >();

  function storedSettingsFile(repoId: string): SettingsFile | undefined {
    const raw = store.getMeta(fileKey(repoId));
    return raw ? (JSON.parse(raw) as SettingsFile) : undefined;
  }

  // The repository as it is reviewed: while its settings file is valid, the
  // file's settings stand in for the ones saved in DiffBadger.
  function effective(repo: StoredRepo): StoredRepo {
    const file = storedSettingsFile(repo.id);
    return {
      ...repo,
      settingsFile: file,
      settings: file?.status === "ok" ? file.settings : repo.settings,
    };
  }

  // Read the settings file from the default branch, or reuse a read from the
  // last minute. Concurrent callers share one read.
  function readSettingsFile(
    repo: StoredRepo,
    fresh = false,
  ): Promise<SettingsFile> {
    const last = fileReads.get(repo.id);
    if (last && !fresh && Date.now() - last.at < SETTINGS_FILE_TTL_MS)
      return last.pending;
    const pending = (async (): Promise<SettingsFile> => {
      const branch = repo.defaultBranch;
      const file = await clientFor(repo.connectionId).readFile(
        refFor(repo),
        branch,
        SETTINGS_FILE,
      );
      const readAt = new Date().toISOString();
      let state: SettingsFile;
      if (!file) state = { status: "none", branch, readAt };
      else {
        const parsed = parseSettingsFile(file.content);
        state = parsed.ok
          ? {
              status: "ok",
              branch,
              readAt,
              sha: file.sha,
              settings: parsed.settings,
            }
          : {
              status: "invalid",
              branch,
              readAt,
              sha: file.sha,
              error: parsed.error,
            };
      }
      // The repository may have been removed while the file was read.
      if (store.repo(repo.id))
        store.setMeta(fileKey(repo.id), JSON.stringify(state));
      return state;
    })();
    fileReads.set(repo.id, { at: Date.now(), pending });
    pending.catch(() => {
      if (fileReads.get(repo.id)?.pending === pending)
        fileReads.delete(repo.id);
    });
    return pending;
  }

  // The repository with current settings, for acting on an event or a job.
  // When the file cannot be read, the last read stands; with no read yet,
  // the error goes to the caller.
  async function withCurrentSettings(repo: StoredRepo): Promise<StoredRepo> {
    try {
      await readSettingsFile(repo);
    } catch (e) {
      if (!storedSettingsFile(repo.id)) throw e;
      log("settings file read failed, using the last read", {
        repo: repo.name,
        error: errorText(e),
      });
    }
    return effective(repo);
  }

  // ---------- reading repository files ----------

  // Context and instructions files at ref, plus nested context files in the
  // changed folders and anything they @import, for resolveSources.
  async function readSources(
    repo: StoredRepo,
    ref: string,
    changed: string[] | null,
    // Only the portal's file view shows when each file last changed.
    withUpdatedAt = false,
    revision?: Revision,
  ) {
    const client = clientFor(repo.connectionId);
    const r = refFor(repo);
    const files: Files = {};
    const wanted = new Set([...repo.contextPaths, repo.instructionsPath]);
    if (repo.nestedContext) {
      const names = nestableNames(repo);
      if (names.length) {
        const found = revision
          ? (await revision.listFiles()).filter((p) =>
              names.includes(p.slice(p.lastIndexOf("/") + 1)),
            )
          : await client.findFiles(r, ref, names);
        const dirs = changed ? changedDirs(changed) : null;
        for (const p of found)
          if (p.includes("/") && (!dirs || dirs.has(dirOf(p)))) wanted.add(p);
      }
    }
    const read = async (path: string) => {
      if (path in files) return;
      const file = revision
        ? await revision.instruction(path)
        : await client.readFile(r, ref, path, { withUpdatedAt });
      if (file) files[path] = file;
    };
    await Promise.all([...wanted].map(read));
    // Follow @imports a few levels deep.
    for (let depth = 0; depth < MAX_IMPORT_DEPTH; depth++) {
      const next = Object.entries(files)
        .flatMap(([path, f]) => importsOf(path, f.content))
        .filter((p) => !(p in files));
      if (!next.length) break;
      await Promise.all(next.map(read));
    }
    return files;
  }

  // ---------- events ----------

  function describe(kind: HostEvent & { kind: "pull" }) {
    switch (kind.action) {
      case "opened":
        return `Opened by ${kind.actor}`;
      case "reopened":
        return `Reopened by ${kind.actor}`;
      case "pushed":
        return `New commits pushed by ${kind.actor}`;
      case "ready":
        return `Marked ready for review by ${kind.actor}`;
      case "labeled":
        return `Labeled ${kind.label}${kind.actor ? " by " + kind.actor : ""}`;
      default:
        return kind.action;
    }
  }

  const ctx: ServiceContext = {
    store,
    config,
    log,
    clientFor,
    refFor,
    effective,
  };

  async function handleEvent(event: HostEvent) {
    if (event.kind === "ping") return;
    const found = store.repoByExternal(
      event.connectionId,
      event.repoExternalId,
    );
    if (!found) return; // not enrolled
    // An event is not lost over a settings file that cannot be read: the
    // last read, or else the saved settings, decide it.
    const repo = await withCurrentSettings(found).catch(() => effective(found));
    // The repository may have been removed while the file was read; nothing
    // may be written for it after that.
    if (!stillCurrent(store, found)) return;
    // In polling mode the poller reports health as the time of its last check.
    if (config.webhooks)
      store.updateRepo(repo.id, {
        hook: { status: "ok", lastAt: new Date().toISOString() },
      });
    if (event.kind === "comment") return handleComment(ctx, repo, event);

    const pull = store.pull(repo.id, event.pr, repo.options?.shadow);
    const queue = (kind: JobKind, detail: string, delayMs = 0) =>
      store.queue(
        { repoId: repo.id, pr: event.pr, event: describe(event), detail },
        kind,
        delayMs,
      );
    switch (event.action) {
      case "closed":
        store.cancelJobs(repo.id, event.pr);
        return;
      case "opened":
      case "reopened":
      case "ready":
        queue("opened", "Checking triggers");
        if (event.after)
          store.setPull(repo.id, event.pr, { lastSeenHead: event.after });
        return;
      case "labeled": {
        const s = repo.settings;
        if (
          !s.optInLabel ||
          event.label?.toLowerCase() !== s.optInLabel.toLowerCase()
        )
          return;
        if (!pull.lastReviewedHead) queue("opened", "Checking triggers");
        else if (
          githubApprover(repo) &&
          s.rereviewOnPush &&
          pull.lastReviewedHead !== pull.lastSeenHead
        )
          queue("pushed", "Checking approval for unreviewed commits");
        return;
      }
      case "pushed": {
        if (event.after)
          store.setPull(repo.id, event.pr, { lastSeenHead: event.after });
        // Never reviewed (a draft, or skipped by a rule that may no longer
        // apply): check it like a new pull request.
        if (!pull.lastReviewedHead) {
          queue("opened", "Checking triggers");
          return;
        }
        if (!repo.settings.rereviewOnPush) {
          store.addEvent({
            repoId: repo.id,
            pr: event.pr,
            event: describe(event),
            outcome: "skipped",
            detail: "Re-review on push is off",
          });
          return;
        }
        const wait = repo.settings.settleMinutes;
        queue(
          "pushed",
          wait
            ? `Waiting ${wait} minute${wait === 1 ? "" : "s"} for more pushes`
            : "Queued",
          wait * 60_000,
        );
        return;
      }
      default:
        return;
    }
  }

  const polling = createPolling({ ...ctx, handleEvent });

  // ---------- jobs ----------

  async function runJob(job: Job) {
    const found = store.repo(job.repoId);
    if (!found)
      return store.finishJob(job.id, "cancelled", null, "Repository removed");
    let repo = effective(found);
    // Jobs queued before events were recorded with them have none.
    const eventId =
      job.eventId ??
      store.addEvent({
        repoId: repo.id,
        pr: job.pr,
        event: "Review requested",
        outcome: "queued",
        detail: "",
      });
    const asked = ASKED.includes(job.kind);
    const started = Date.now();
    const event = store.eventTime(eventId) ?? started;
    const timer = reviewTimer(
      started,
      event,
      Date.parse(job.runAfter),
      job.attempts,
    );
    const { time, metrics } = timer;
    let head = "";
    const headChanged = () =>
      !asked && !!head && store.seenHead(repo.id, job.pr) !== head;
    const checkHead = () => {
      if (headChanged())
        throw new Superseded("A newer push superseded this review");
    };
    const model = reviewer(
      repo,
      config,
      () => store.repo(repo.id),
      routeFor,
      () => {
        checkHead();
        metrics.calls++;
      },
    );
    const totals = () => ({
      ...model.totals(prices().models),
      durationMs: Date.now() - started,
      metrics: job.question ? undefined : timer.snapshot(),
      effort: repo.options?.reasoningEffort ?? null,
      shadow: job.shadow,
      question: job.question,
    });
    const skip = (
      detail: string,
      outcome: "skipped" | "waiting" = "skipped",
    ) => {
      store.setEvent(eventId, outcome, detail);
      store.finishJob(
        job.id,
        "done",
        null,
        job.kind === "manual" && githubApprover(repo) ? detail : null,
      );
    };
    // Pull request state is written only while the repository exists, so a
    // repository removed during a review leaves no rows behind.
    const savePull = (
      change: Parameters<Store["setPull"]>[2],
      shadow?: boolean,
    ) => {
      if (store.repo(repo.id)) store.setPull(repo.id, job.pr, change, shadow);
    };
    try {
      repo = await time("hostMs", () => withCurrentSettings(found));
      if (job.shadow !== !!repo.options?.shadow)
        return skip("Publication mode changed. Request a fresh review.");
      if (job.question && !repo.settings.commands)
        return skip("Comment commands are off");
      const client = clientFor(repo.connectionId);
      const ref = refFor(repo);
      const beforeComment = ref.beforeComment;
      ref.beforeComment = () => {
        checkHead();
        beforeComment?.();
      };
      const seen = store.seenHead(repo.id, job.pr);
      const pull = await time("hostMs", () => client.getPull(ref, job.pr));
      head = pull.headSha;
      const state = store.pull(repo.id, job.pr, job.shadow);
      // A webhook can beat the host read back. Keep the newer observation.
      if (state.lastSeenHead !== seen) checkHead();
      else if (!job.question) savePull({ lastSeenHead: pull.headSha });
      const admission = await time("hostMs", () =>
        admit({
          client,
          ref,
          repo,
          pull,
          state,
          kind: job.kind,
        }),
      );
      checkHead();
      if (!admission.go) {
        if (admission.gate === "force push")
          savePull({ lastReviewedHead: pull.headSha }, job.shadow);
        return skip(
          admission.verdict.reason.replace(/\.$/, ""),
          admission.verdict.outcome === "wait" ? "waiting" : "skipped",
        );
      }
      const { changes, scope, since, listing, lines } = admission;
      // The whole pull request's files, once read, for stable finding IDs.
      let prFiles = admission.prFiles;
      const summaryOnlyReason =
        admission.verdict.outcome === "summary"
          ? admission.verdict.reason
          : undefined;

      const ensureCurrent = async () => {
        const latest = await time("hostMs", () => client.getPull(ref, job.pr));
        checkHead();
        const saved = store.repo(repo.id);
        if (
          !saved ||
          job.shadow !== !!saved.options?.shadow ||
          (job.kind !== "manual" && !saved.enabled)
        )
          throw Error(
            "Reviews stopped or publication mode changed during review",
          );
        if (
          latest.state !== "open" ||
          latest.headSha !== pull.headSha ||
          latest.baseSha !== pull.baseSha
        )
          throw new Superseded(
            "Pull request changed during review. Discarded stale results.",
          );
      };
      if (job.question)
        return await answerQuestion({
          store,
          job: { ...job, question: job.question },
          repo,
          client,
          ref,
          pull,
          state,
          files: changes.files,
          lines,
          maxDiffChars: config.maxDiffChars,
          model,
          eventId,
          ensureCurrent,
          skip,
          totals,
        });
      let linkError = false;
      const linked = repo.options?.linkedItems
        ? await time("hostMs", () => client.linkedItems(ref, pull)).catch(
            () => {
              linkError = true;
              return [];
            },
          )
        : [];
      const cache = caches.get(client) ?? revisionCache();
      caches.set(client, cache);
      const target = pull.baseSha || pull.targetBranch;
      const revision = cache(client, ref, target, metrics);
      const evidence = evidenceReader(
        { listFiles: revision.listFiles, readFile: client.readFile },
        ref,
        pull.baseSha,
        repo.settings.ignorePaths,
        new Set(changes.files.map((f) => f.path)),
        {
          sha: pull.headSha,
          files: async () => {
            if (changes.truncated) return;
            if (!changes.incremental) return changes.files;
            if (prFiles) return changes.files.concat(prFiles);
            // Azure can list rename metadata without fetching any file bodies.
            const full = await client.listChanges(ref, pull, undefined, {
              skip: () => true,
            });
            if (!full.truncated) return changes.files.concat(full.files);
          },
        },
      );
      const result = await analyze({
        linked,
        options: repo.options,
        files: changes.files,
        settings: repo.settings,
        maxChars: config.maxDiffChars,
        memory: state.memory,
        scope,
        pull,
        summaryOnly: !!summaryOnlyReason,
        evidence: (batch, comparisons, checks) => {
          checkHead();
          return time("hostMs", () => evidence(batch, comparisons, checks));
        },
        sources: async (paths) =>
          resolveSources(
            repo,
            await time("hostMs", () =>
              readSources(repo, target, paths, false, revision),
            ),
            paths,
          ),
        ask: (system, user, verification, checkState, checks) =>
          time(verification ? "verificationMs" : "analysisMs", () =>
            model.ask(system, user, checkState, checks),
          ),
      });
      checkHead();
      const gaps = [
        ...(linkError ? ["Linked work could not be read"] : []),
        ...(revision.truncated
          ? ["The host returned only part of the target tree"]
          : []),
        ...(changes.truncated
          ? ["The host listed only part of the changed files"]
          : []),
      ];
      for (const gap of gaps) {
        result.gaps.push(gap);
        result.coverage.gaps.push(gap);
        result.coverage.partial = true;
      }
      const { plan, coverage } = result;
      const candidates = placeFindings(
        result.raw,
        repo.settings,
        plan,
        !!summaryOnlyReason,
      );
      await validateFixes(
        candidates,
        plan,
        async (path) =>
          (await time("hostMs", () => client.readFile(ref, pull.headSha, path)))
            ?.content,
      );
      // Identical lines are counted across the whole pull request, so an
      // incremental review gives a finding the ID a full review would. Read
      // before the staleness check; without it IDs fall back to this scope.
      if (changes.incremental && candidates.length && !prFiles)
        prFiles = await time("hostMs", () =>
          client.listChanges(ref, pull, undefined, listing),
        )
          .then((full) => full.files)
          .catch(() => undefined);
      await ensureCurrent();
      const current = store.pull(repo.id, job.pr, job.shadow);
      if (!asked && (current.paused || !store.repo(repo.id)?.enabled))
        throw Error("Automatic reviews stopped during this review");
      const { issues, findings, progress } = reconcile(
        current.memory,
        candidates,
        plan,
        changes.files,
        coverage.partial,
        prFiles,
      );
      // The host keeps the original inline thread. Surface the latest state
      // and location in the editable summary on subsequent observations.
      for (const finding of findings) {
        if (
          state.publish.inlineKeys.includes(findingKey(finding)) ||
          (!state.memory.issues.length &&
            state.publish.inlineKeys.includes(
              findingKey({ ...finding, id: undefined }),
            ))
        )
          finding.posted = "summary";
      }
      const memory = {
        issues,
        dependencies: coverage.partial
          ? state.memory.dependencies
          : result.dependencies,
        incomplete: coverage.partial,
      };
      const report = () =>
        renderSummary({
          summary: result.summary,
          insights: result.insights,
          findings,
          settings: repo.settings,
          plan,
          coverage,
          progress,
          gaps: result.gaps,
          model: model.model,
          fallbackReason: model.reason,
          headSha: pull.headSha,
          scope,
          sinceSha: since,
          summaryOnlyReason,
          brokenSettingsFile:
            repo.settingsFile?.status === "invalid"
              ? repo.settingsFile.branch
              : undefined,
        });
      const at = new Date().toISOString();
      const base: Omit<
        Review,
        | "status"
        | "inputTokens"
        | "outputTokens"
        | "cost"
        | "findings"
        | "comments"
        | "summary"
      > = {
        id: randomUUID(),
        repoId: repo.id,
        model: model.model,
        pr: pull.number,
        title: pull.title,
        at,
        scope: summaryOnlyReason ? "summary" : scope,
        headSha: pull.headSha,
        changed: plan.reviewed,
        manual: job.kind === "manual" || undefined,
      };

      if (!plan.reviewed.length && !coverage.partial) {
        savePull({ lastReviewedHead: pull.headSha }, job.shadow);
        return skip(
          changes.files.length
            ? "Only ignored, deleted, binary or renamed files changed"
            : "No changes since the last review",
        );
      }
      const summary = report();
      const showSummary =
        coverage.partial ||
        !!model.reason ||
        result.insights.signals.some(
          (s) => s.assessment?.outcome !== "permitted",
        ) ||
        progress.length > 0 ||
        repo.settings.commentMode !== "inline" ||
        !!summaryOnlyReason ||
        findings.some((f) => f.posted === "summary") ||
        !!state.publish.summaryCommentId;
      // What the host shows, kept with the review for Activity.
      const posted: PostedComments = {
        summary: showSummary ? summary : "",
        inline: postedInline(findings, repo.settings),
      };
      let published = job.shadow
        ? { ...state.publish, rejected: [] as string[] }
        : await time("publishMs", () =>
            client.publish(
              ref,
              pull,
              {
                summary: showSummary ? summary : "",
                inline: inlineComments(findings, repo.settings),
              },
              state.publish,
            ),
          );
      // Lines the host refused move into the summary.
      if (published.rejected.length) {
        for (const f of findings)
          if (
            f.posted === "inline" &&
            published.rejected.includes(findingKey(f))
          )
            f.posted = "summary";
        await ensureCurrent();
        const again = report();
        posted.summary = again;
        posted.inline = postedInline(findings, repo.settings);
        published = await time("publishMs", () =>
          client.publish(ref, pull, { summary: again, inline: [] }, published),
        );
      }
      if (!store.repo(repo.id))
        return store.finishJob(job.id, "cancelled", null, "Repository removed");
      // A dismissal can arrive while the host is accepting the comments.
      const after = store.pull(repo.id, job.pr, job.shadow).memory;
      for (const issue of after.issues) {
        const before = current.memory.issues.find((i) => i.id === issue.id);
        const updated = memory.issues.find((i) => i.id === issue.id);
        if (updated && before?.status !== issue.status)
          updated.status = issue.status;
      }
      savePull(
        {
          lastReviewedHead: pull.headSha,
          memory,
          publish: job.shadow
            ? undefined
            : {
                summaryCommentId: published.summaryCommentId,
                summaryThreadId: published.summaryThreadId,
                inlineKeys: published.inlineKeys,
                inlineThreads: published.inlineThreads,
              },
        },
        job.shadow,
      );

      const done: Review = {
        ...base,
        status: "done",
        ...totals(),
        insights: result.insights,
        coverage,
        progress,
        findings: findings.length,
        comments: findings,
        summary: result.summary,
        posted,
      };
      store.addReview(done);
      store.setEvent(
        eventId,
        "reviewed",
        `${coverage.partial ? "Partial review. " : ""}Reviewed ${plan.reviewed.length} file${plan.reviewed.length === 1 ? "" : "s"} with ${model.model}: ${findings.length ? `${findings.length} finding${findings.length === 1 ? "" : "s"}` : "no confirmed findings"}`,
      );
      store.finishJob(job.id, "done", done.id, null);
      log("review done", {
        repo: repo.name,
        pr: pull.number,
        findings: findings.length,
      });
    } catch (e) {
      if (!store.repo(repo.id))
        return store.finishJob(job.id, "cancelled", null, "Repository removed");
      // An obsolete request can fail on the wire as the push arrives.
      // Retrying that failure would absorb and delay the replacement job.
      const superseded = e instanceof Superseded || headChanged();
      const message =
        superseded && !(e instanceof Superseded)
          ? "A newer push superseded this review"
          : errorText(e);
      const retry =
        !superseded && isRetryable(e) && job.attempts < MAX_ATTEMPTS;
      log(superseded ? "review superseded" : "review failed", {
        repo: repo.name,
        pr: job.pr,
        error: message,
        retry,
      });
      const failed: Review = {
        id: randomUUID(),
        repoId: repo.id,
        pr: job.pr,
        title: `Pull request #${job.pr}`,
        at: new Date().toISOString(),
        status: superseded ? "superseded" : "failed",
        error: message,
        scope: "full",
        headSha: head,
        ...totals(),
        findings: 0,
        changed: [],
        comments: [],
        summary: "",
        manual: job.kind === "manual" || undefined,
      };
      if (superseded) {
        store.addReview(failed);
        store.setEvent(eventId, "skipped", message);
        return store.finishJob(job.id, "cancelled", failed.id, message);
      }
      if (retry) {
        if (failed.usage?.length) store.addReview(failed);
        store.setEvent(eventId, "queued", `Retrying: ${message}`);
        store.retryJob(job.id, 30_000 * job.attempts, message);
        return;
      }
      store.addReview(failed);
      store.setEvent(eventId, "failed", message);
      store.finishJob(job.id, "failed", failed.id, message);
    }
  }

  // Model prices as last pulled from the price list, with the models it
  // marks as something other than chat.
  type StoredPrices = Prices & { notChat?: string[] };
  function stored(): StoredPrices {
    const raw = store.getMeta("prices");
    return raw ? (JSON.parse(raw) as StoredPrices) : { at: null, models: {} };
  }
  function prices(): Prices {
    const { at, models } = stored();
    return { at, models };
  }
  function notChat(): ReadonlySet<string> {
    return new Set(stored().notChat ?? []);
  }

  // Pull prices from the price list. A failed pull keeps the last prices.
  // Reviews priced as unknown get a cost once their model has a price.
  async function syncPrices(): Promise<{ ok: boolean; detail: string }> {
    if (!config.pricesUrl)
      return { ok: false, detail: "Price updates are off" };
    try {
      const { prices: models, notChat } = await fetchPriceList(
        config.pricesUrl,
      );
      store.setMeta(
        "prices",
        JSON.stringify({
          at: new Date().toISOString(),
          models,
          notChat,
        } satisfies StoredPrices),
      );
      store.fillMissingCosts((v) => usageCost(models, v.model, v.usage ?? [v]));
      return { ok: true, detail: `${Object.keys(models).length} prices` };
    } catch (e) {
      log("price list pull failed", { error: errorText(e) });
      return { ok: false, detail: errorText(e) };
    }
  }

  // Look up the latest release. A failed check keeps the last answer.
  async function checkForUpdate() {
    if (!config.updatesUrl) return;
    try {
      store.setMeta(
        "latest_release",
        await fetchLatestRelease(config.updatesUrl),
      );
    } catch (e) {
      log("update check failed", { error: errorText(e) });
    }
  }
  // The release to update to, or null. Compared with the running version each
  // time, so the notice goes away once the update is done.
  function update(): Update | null {
    const latest = config.updatesUrl && store.getMeta("latest_release");
    return latest && isNewer(latest, VERSION)
      ? { version: latest, url: releaseUrl(latest) }
      : null;
  }

  // Refresh every key's model list from its provider. A key that fails keeps
  // its last list, so a short outage does not empty the model picker.
  async function syncModels() {
    for (const p of store.providers()) {
      const saved = store.provider(p.id);
      if (!saved) continue;
      try {
        const models = await listModels(
          {
            kind: p.kind,
            key: sealer.open(saved.keySealed),
            baseUrl: p.baseUrl,
          },
          config,
          notChat(),
        );
        if (store.provider(p.id)) store.setProviderModels(p.id, models);
      } catch (e) {
        log("model list sync failed", {
          provider: p.label,
          error: errorText(e),
        });
      }
    }
  }

  // ---------- loop ----------

  let intervals: NodeJS.Timeout[] = [];
  let startup: NodeJS.Timeout[] = [];
  // Clearing a timer does not cancel a callback already awaiting the host.
  const pending = new Set<Promise<unknown>>();
  function background(task: Promise<unknown>) {
    pending.add(task);
    void task
      .catch((e) => log("background task failed", { error: errorText(e) }))
      .finally(() => pending.delete(task));
  }

  let stopped = false;
  let running = 0;
  const CONCURRENCY = 2;
  async function tick() {
    while (!stopped && running < CONCURRENCY) {
      const job = store.claimJob();
      if (!job) return;
      running++;
      background(
        runJob(job).finally(() => {
          running--;
        }),
      );
    }
  }

  return {
    clientFor,
    forget,
    refFor,
    githubHookUrl,
    hookUrl,
    readSources,
    readSettingsFile,
    effective,
    handleEvent,
    // What a pull request's next automatic trigger would get. Reads only.
    checkPull: (repoId: string, pr: number) =>
      checkPull({ ...ctx, withCurrentSettings }, repoId, pr),
    tick,
    poll: polling.poll,
    checkNow: polling.checkNow,
    idle: polling.idle,
    refreshHook: polling.refreshHook,
    baseline: polling.baseline,
    connectionConfig,
    // Wait until no job is running and none is due, for tests.
    async drain(timeoutMs = 10_000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        await tick();
        if (!running && !store.dueJobs()) return;
        if (Date.now() > end) throw Error("Jobs did not finish in time");
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    syncModels,
    syncPrices,
    checkForUpdate,
    update,
    prices,
    notChat,
    start() {
      if (intervals.length) return;
      stopped = false;
      store.requeueRunning();
      intervals = [
        setInterval(() => void tick(), 1000),
        setInterval(
          () => background(polling.poll()),
          config.pollSeconds * 1000,
        ),
        setInterval(() => background(syncModels()), MODEL_SYNC_MS),
        setInterval(() => background(syncPrices()), PRICE_SYNC_MS),
        setInterval(() => background(checkForUpdate()), UPDATE_CHECK_MS),
      ];
      startup = [
        setTimeout(() => background(polling.poll()), 5000),
        // Prices first: they also say which OpenAI models are not for chat.
        setTimeout(() => {
          background(checkForUpdate());
          background(
            syncPrices().then(() => {
              if (!stopped) return syncModels();
            }),
          );
        }, 10_000),
      ];
    },
    async stop() {
      stopped = true;
      startup.forEach(clearTimeout);
      intervals.forEach(clearInterval);
      startup = [];
      intervals = [];
      await Promise.allSettled(pending);
    },
  };
}

export type Service = ReturnType<typeof createService>;
