// The checks a review job passes before any model call, in the worker's
// order: the pull request's state, the repository switch, a pause, an
// already reviewed head, metadata rules, then the change listing and size limit.
// The worker (runJob) and the pull request check both call admit(), so what
// the check reports is what a job would do.
import type { JobKind, PullState } from "./db.ts";
import type {
  ChangedFile,
  Changes,
  HostClient,
  ListChangesOptions,
  PullFacts,
  RepoRef,
} from "./hosts/types.ts";
import { ignoreMatcher } from "./review.ts";
import { affectedFiles } from "./continuity.ts";
import {
  approvalDecision,
  eligibility,
  needsApproval,
  sizeDecision,
  type Decision,
} from "../shared/triggers.ts";
import type { StoredRepo } from "./context.ts";

// Requested reviews bypass automatic triggers and skip rules, but still
// require approval when a GitHub approver is configured.
export const ASKED: JobKind[] = ["manual", "command", "full", "question"];

// Which check stopped the job.
export type Gate =
  "closed" | "off" | "paused" | "reviewed" | "force push" | "rules";

type Scope = "full" | "incremental";

export type Admission =
  | {
      go: false;
      gate: Gate;
      verdict: Decision;
      // Known once the changes were listed.
      lines?: number;
      scope?: Scope;
    }
  | {
      go: true;
      // decide()'s verdict for an automatic job: review or summary.
      verdict: Decision;
      changes: Changes;
      // The whole pull request's files, when an incremental listing needed them.
      prFiles?: ChangedFile[];
      lines: number;
      scope: Scope;
      since?: string;
      listing: ListChangesOptions;
    };

export function countChanges(
  files: ChangedFile[],
  skip: (path: string) => boolean,
) {
  return files.reduce(
    (n, f) =>
      skip(f.path) || (f.previousPath && skip(f.previousPath))
        ? n
        : n + f.additions + f.deletions,
    0,
  );
}

// Reasons without a trailing period are the ones the worker records as they
// are; decide()'s reasons end in one, which the worker strips.
export async function admit(input: {
  client: HostClient;
  ref: RepoRef;
  repo: StoredRepo;
  pull: PullFacts;
  state: PullState;
  kind: JobKind;
}): Promise<Admission> {
  const { client, ref, repo, pull, state, kind } = input;
  const asked = ASKED.includes(kind);
  const stop = (
    gate: Gate,
    outcome: Decision["outcome"],
    reason: string,
    tab: Decision["tab"] = null,
  ): Admission => ({ go: false, gate, verdict: { outcome, reason, tab } });

  if (pull.state !== "open")
    return stop("closed", "closed", "The pull request is closed");
  if (!asked) {
    if (!repo.enabled)
      return stop("off", "skip", "Reviews are off for this repository");
    if (state.paused)
      return stop(
        "paused",
        "paused",
        "Paused on this pull request with @diffbadger pause",
      );
    if (state.lastReviewedHead === pull.headSha)
      return stop("reviewed", "reviewed", "This commit was already reviewed");
  } else if (kind !== "manual" && !repo.enabled)
    return stop("off", "skip", "Reviews are off for this repository");

  const label = repo.settings.optInLabel;
  const optInLabelActor =
    needsApproval(repo, pull.author) &&
    label &&
    pull.labels.some((l) => l.toLowerCase() === label.toLowerCase())
      ? await client.labelActor?.(ref, pull.number, label)
      : undefined;
  const facts = { ...pull, branch: pull.targetBranch, optInLabelActor };
  const verdict = asked
    ? approvalDecision(repo, facts)
    : eligibility(repo, facts);
  if (verdict) return { go: false, gate: "rules", verdict };

  const since =
    kind === "pushed" && repo.settings.rereviewScope === "incremental"
      ? (state.lastReviewedHead ?? undefined)
      : undefined;
  // Ignored files are listed without their contents being read.
  const listing = { skip: ignoreMatcher(repo.settings.ignorePaths) };
  let changes = await client.listChanges(ref, pull, since, listing);
  // After a force push only the whole pull request can be reviewed again.
  if (changes.forcePushed && !repo.settings.fullOnForcePush)
    return stop(
      "force push",
      "skip",
      "History was rewritten by a force push and full reviews after a force push are off",
      "Triggers",
    );
  if (changes.incremental && state.memory.incomplete)
    changes = await client.listChanges(ref, pull, undefined, listing);
  const scope: Scope = changes.incremental ? "incremental" : "full";
  let prFiles: ChangedFile[] | undefined;
  if (changes.incremental) {
    const affected = affectedFiles(state.memory, changes.files);
    if (affected.size) {
      const full = await client.listChanges(ref, pull, undefined, listing);
      prFiles = full.files;
      if (full.truncated) changes.truncated = true;
      const byPath = new Map(changes.files.map((f) => [f.path, f]));
      for (const file of full.files) {
        const previousPath =
          byPath.get(file.path)?.previousPath ?? file.previousPath;
        if (
          affected.has(file.path) ||
          (previousPath && affected.has(previousPath))
        )
          byPath.set(file.path, { ...file, previousPath });
      }
      changes.files = [...byPath.values()];
    }
  }
  const lines = countChanges(changes.files, listing.skip);
  const go = (verdict: Decision): Admission => ({
    go: true,
    verdict,
    changes,
    prFiles,
    lines,
    scope,
    since,
    listing,
  });
  if (asked) return go({ outcome: "review", reason: "Requested", tab: null });
  const d = sizeDecision(repo.settings, lines);
  if (d.outcome === "skip" || d.outcome === "wait")
    return { go: false, gate: "rules", verdict: d, lines, scope };
  return go(d);
}
