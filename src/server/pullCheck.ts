// The pull request check: what happened to one pull request and what
// DiffBadger would do with it now, and why. It only reads: no events, jobs or
// pull request state are written, and the host gets read calls only. The
// verdict comes from the same gates the worker uses (gates.ts).
import type { PullFacts } from "./hosts/types.ts";
import { SETTINGS_FILE, type Host, type PullCheck } from "../shared/types.ts";
import type { Decision } from "../shared/triggers.ts";
import { ignoreMatcher } from "./review.ts";
import { admit, countChanges } from "./gates.ts";
import { parsePullLink } from "../shared/pullLink.ts";
import {
  HttpError,
  errorText,
  type ServiceContext,
  type StoredRepo,
} from "./context.ts";

// ---------- pull request links ----------

// The added repository and pull request number a pasted link points at
// (shared/pullLink.ts), or the error to show.
export function findPull<R extends { host: Host; url: string }>(
  text: string,
  repos: R[],
): { repo: R; pr: number } {
  const link = parsePullLink(text, repos);
  if (!link)
    throw new HttpError(
      400,
      "That isn't a pull request link. Paste a GitHub or Azure DevOps pull request URL, such as https://github.com/owner/repo/pull/15.",
    );
  if (!link.added)
    throw new HttpError(
      404,
      `${link.name} isn't added to DiffBadger. Add it under Repositories.`,
    );
  return { repo: link.repo, pr: link.pr };
}

// ---------- the check ----------

export type CheckContext = ServiceContext & {
  withCurrentSettings(repo: StoredRepo): Promise<StoredRepo>;
};

const EVENTS = 12;

export async function checkPull(
  ctx: CheckContext,
  repoId: string,
  pr: number,
): Promise<PullCheck> {
  const { store, config } = ctx;
  const found = store.repo(repoId);
  if (!found) throw new HttpError(404, "That repository was removed");
  const notes: PullCheck["notes"] = [];
  // A job with no read of the settings file yet stops until it can read
  // one; the check still answers, from the saved settings.
  let repo: StoredRepo;
  try {
    repo = await ctx.withCurrentSettings(found);
  } catch (e) {
    repo = ctx.effective(found);
    notes.push({
      warn: true,
      text: `Could not read ${SETTINGS_FILE}: ${errorText(e)}. This check used the saved settings; a review job needs the file read first.`,
    });
  }
  const shadow = !!repo.options?.shadow;
  const client = ctx.clientFor(repo.connectionId);
  const ref = ctx.refFor(repo);
  let pull: PullFacts;
  try {
    pull = await client.getPull(ref, pr);
  } catch (e) {
    if ((e as { status?: number }).status === 404)
      throw new HttpError(
        404,
        `${repo.host} has no pull request #${pr} in ${repo.name}`,
      );
    throw e;
  }
  const state = store.pull(repo.id, pr, shadow);

  // The automatic trigger it would get next: a push once it was reviewed,
  // otherwise the same check a new pull request gets.
  const kind = state.lastReviewedHead ? "pushed" : "opened";
  const admission = await admit({ client, ref, repo, pull, state, kind });
  let verdict: Decision = { ...admission.verdict };
  if (
    kind === "pushed" &&
    !repo.settings.rereviewOnPush &&
    (admission.go ||
      admission.gate === "force push" ||
      admission.gate === "rules")
  )
    // A push is turned away before a job is queued (service.ts handleEvent).
    verdict = {
      outcome: "skip",
      reason: "Re-review on push is off",
      tab: "Triggers",
    };
  else if (admission.go && verdict.outcome === "review")
    verdict.reason =
      kind === "pushed"
        ? `It passes every check. The commits since the last review get ${admission.scope === "incremental" ? "an incremental" : "a full"} review`
        : "It passes every check, so it gets a full review";
  verdict.reason = verdict.reason.replace(/\.$/, "");

  // Stopped before the lines were counted: count the whole pull request for
  // the facts.
  let lines = admission.lines ?? null;
  const scope = admission.scope ?? "full";
  if (lines === null) {
    const skip = ignoreMatcher(repo.settings.ignorePaths);
    lines = await client
      .listChanges(ref, pull, undefined, { skip })
      .then((c) => countChanges(c.files, skip))
      .catch(() => null);
  }

  if (!store.provider(repo.providerId))
    notes.push({
      warn: true,
      text: "This repository has no API key, so no review can run. Pick one on the Reviewer tab.",
    });
  if (shadow)
    notes.push({
      text: "Shadow mode is on: reviews stay in Activity and are not posted on the pull request.",
    });
  const file = repo.settingsFile;
  if (file?.status === "invalid")
    notes.push({
      warn: true,
      text: `${SETTINGS_FILE} on ${file.branch} has errors, so the saved settings apply: ${file.error}`,
    });
  else if (file?.status === "ok")
    notes.push({
      text: `The Triggers, Skipping and Comments settings come from ${SETTINGS_FILE} on ${file.branch}.`,
    });
  const hook = repo.hook;
  const hookName = repo.host === "GitHub" ? "webhook" : "service hook";
  if (config.webhooks) {
    if (hook.status === "failing")
      notes.push({
        warn: true,
        text: `The ${hookName} is failing${hook.detail ? `: ${hook.detail}` : ""}. The five-minute sweep still finds new pull requests and pushes.`,
        at: hook.lastAt,
      });
  } else if (hook.status === "failing")
    notes.push({
      warn: true,
      text: hook.detail ?? `The last check of ${repo.host} failed`,
      at: hook.lastAt,
    });
  else
    notes.push(
      hook.lastAt
        ? { text: `Polling mode: last checked ${repo.host}`, at: hook.lastAt }
        : { text: `Polling mode: ${repo.host} has not been checked yet` },
    );
  if (!repo.settings.commands)
    notes.push({
      text: "Comment commands are off, so @diffbadger review and the other commands are ignored here.",
    });

  const last = store
    .pullReviews(repo.id, pr)
    .find((v) => !v.question && !!v.shadow === shadow);
  const job = store.activeJob(repo.id, pr);
  return {
    repoId: repo.id,
    pr,
    url: pull.url,
    title: pull.title,
    state: pull.state,
    draft: pull.draft,
    author: pull.author,
    authorIsBot: pull.authorIsBot,
    targetBranch: pull.targetBranch,
    labels: pull.labels,
    headSha: pull.headSha,
    lines,
    scope,
    verdict,
    notes,
    events: store.pullEvents(repo.id, pr, EVENTS),
    lastReview: last
      ? {
          id: last.id,
          at: last.at,
          status: last.status,
          error: last.error,
          headSha: last.headSha,
          scope: last.scope,
          findings: last.findings,
          partial: !!last.coverage?.partial,
        }
      : null,
    job: job
      ? {
          kind: job.kind,
          status: job.status === "running" ? "running" : "queued",
          runAfter: job.runAfter,
        }
      : null,
    shadow,
  };
}
