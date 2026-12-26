// When a pull request gets reviewed. The portal's tester and summary use the
// same checks the service applies to real events.
import { BOT_HANDLE, type Repository } from "./types.ts";

// Branch patterns support * as a wildcard: release/* matches release/1.2.
export function branchMatches(pattern: string, branch: string) {
  const re = new RegExp(
    "^" +
      pattern
        .split("*")
        .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$",
  );
  return re.test(branch);
}

export type PrFacts = {
  branch: string; // target branch
  author: string;
  authorIsBot?: boolean; // the host says the author is a bot account
  labels: string[];
  optInLabelActor?: string;
  draft: boolean;
  lines: number; // added plus removed
};

// decide() gives the first four. A review job and the pull request check can
// also stop on the pull request's own state: closed, paused with
// @diffbadger pause, or its head already reviewed.
export type Decision = {
  outcome:
    "review" | "summary" | "wait" | "skip" | "closed" | "paused" | "reviewed";
  reason: string;
  tab: "Triggers" | "Skipping" | null; // where the deciding setting lives
};

type DecideConfig = Pick<Repository, "host" | "enabled" | "settings">;

export function githubApprover(repo: DecideConfig) {
  return repo.host === "GitHub" ? repo.settings.githubReviewApprover || "" : "";
}

export function needsApproval(repo: DecideConfig, author: string) {
  const approver = githubApprover(repo);
  return !!approver && author.toLowerCase() !== approver.toLowerCase();
}

// Named approval also applies to reviews started by hand or by comment.
export function approvalDecision(
  repo: DecideConfig,
  pr: Pick<PrFacts, "author" | "labels" | "optInLabelActor">,
): Decision | null {
  if (!needsApproval(repo, pr.author)) return null;
  const approver = githubApprover(repo);
  const label = repo.settings.optInLabel;
  if (
    label &&
    pr.labels.some((l) => l.toLowerCase() === label.toLowerCase()) &&
    pr.optInLabelActor?.toLowerCase() === approver.toLowerCase()
  )
    return null;
  return {
    outcome: "skip",
    reason: label
      ? `Only @${approver} can approve this pull request by adding the ${label} label.`
      : `Set an opt-in label so @${approver} can approve other authors' pull requests.`,
    tab: "Triggers",
  };
}

export function isBot(
  repo: DecideConfig,
  pr: Pick<PrFacts, "author" | "authorIsBot">,
) {
  return (
    !!pr.authorIsBot ||
    repo.settings.bots.includes(pr.author) ||
    pr.author.endsWith("[bot]")
  );
}

// Whether a pull request with these facts gets reviewed when it is opened.
// The first matching check decides.
export function eligibility(
  repo: DecideConfig,
  pr: Omit<PrFacts, "lines">,
): Decision | null {
  const s = repo.settings;
  const labels = pr.labels.map((l) => l.toLowerCase());
  if (!repo.enabled)
    return {
      outcome: "skip",
      reason: "Reviews are off for this repository.",
      tab: null,
    };
  if (s.branches.length && !s.branches.some((b) => branchMatches(b, pr.branch)))
    return {
      outcome: "skip",
      reason: `Target branch ${pr.branch || "(none)"} isn't in the branch list.`,
      tab: "Triggers",
    };
  if (s.skipBots && isBot(repo, pr))
    return {
      outcome: "skip",
      reason: `${pr.author} is a bot.`,
      tab: "Skipping",
    };
  if (s.skipLabel && labels.includes(s.skipLabel.toLowerCase()))
    return {
      outcome: "skip",
      reason: `It has the skip label ${s.skipLabel}.`,
      tab: "Skipping",
    };
  const approval = approvalDecision(repo, pr);
  if (approval) return approval;
  if (
    !githubApprover(repo) &&
    s.optInLabel &&
    !labels.includes(s.optInLabel.toLowerCase())
  )
    return {
      outcome: "skip",
      reason: `It doesn't have the opt-in label ${s.optInLabel}.`,
      tab: "Triggers",
    };
  if (pr.draft && s.drafts === "wait")
    return {
      outcome: "wait",
      reason: "It's a draft. Reviewed when marked ready.",
      tab: "Triggers",
    };
  return null;
}

export function decide(repo: DecideConfig, pr: PrFacts): Decision {
  return eligibility(repo, pr) ?? sizeDecision(repo.settings, pr.lines);
}

export function sizeDecision(
  s: DecideConfig["settings"],
  lines: number,
): Decision {
  if (s.largePr.enabled && lines > s.largePr.maxLines)
    return s.largePr.action === "skip"
      ? {
          outcome: "skip",
          reason: `${lines.toLocaleString("en-US")} changed lines is over the ${s.largePr.maxLines.toLocaleString("en-US")} line limit.`,
          tab: "Skipping",
        }
      : {
          outcome: "summary",
          reason: `${lines.toLocaleString("en-US")} changed lines is over the ${s.largePr.maxLines.toLocaleString("en-US")} line limit, so it gets a summary only.`,
          tab: "Skipping",
        };
  return {
    outcome: "review",
    reason: "It passes every check, so it is reviewed as soon as it opens.",
    tab: null,
  };
}

function listWords(items: string[]) {
  return items.length > 1
    ? items.slice(0, -1).join(", ") + " or " + items[items.length - 1]
    : (items[0] ?? "");
}

// One paragraph describing when this repository gets reviewed.
export function triggerSummary(repo: DecideConfig) {
  const s = repo.settings;
  if (!repo.enabled) return "Reviews are off for this repository.";
  const into = s.branches.length ? ` into ${listWords(s.branches)}` : "";
  const approver = githubApprover(repo);
  const label = approver
    ? ` by @${approver}`
    : s.optInLabel
      ? ` that have the ${s.optInLabel} label`
      : "";
  const drafts =
    s.drafts === "wait"
      ? "when they're opened or marked ready. Drafts wait."
      : "when they're opened, drafts included.";
  const parts = [`Reviews pull requests${into}${label} ${drafts}`];
  if (approver)
    parts.push(
      s.optInLabel
        ? `For everyone else, @${approver} must add the ${s.optInLabel} label, even for requested reviews.`
        : "Other authors' pull requests wait until an opt-in label is configured.",
    );
  if (s.rereviewOnPush) {
    const when = s.settleMinutes
      ? `${s.settleMinutes} minute${s.settleMinutes === 1 ? "" : "s"} after the last push`
      : "after each push";
    const what =
      s.rereviewScope === "incremental"
        ? "looking at new commits and related changes"
        : "looking at the whole pull request";
    parts.push(
      `Reviews again ${when}, ${what}${s.fullOnForcePush && s.rereviewScope === "incremental" ? ", and the whole pull request after a force push" : ""}.`,
    );
  } else parts.push("Doesn't review again after new pushes.");
  if (s.commands)
    parts.push(
      `People with write access can comment ${BOT_HANDLE} review to request one.`,
    );
  return parts.join(" ");
}

// A comment command addressed to the reviewer, or null.
export type Command =
  | "tests"
  | "summarize"
  | `ask ${string}`
  | `${"explain" | "suggest" | "recheck" | "helpful" | "intentional" | "false-positive"}${string}`
  | "review"
  | "full review"
  | "pause"
  | "resume"
  | `dismiss ${string}`
  | `reopen ${string}`;
export function parseCommand(text: string): Command | null {
  const body = text.trim();
  const question = body.match(/^@diffbadger\s+ask\s+([\s\S]+)$/i);
  if (question)
    return question[1].length <= 1500
      ? (("ask " + question[1]) as Command)
      : null;
  const extra = body.match(
    /^@diffbadger\s+(tests|summarize|(?:explain|suggest|recheck)(?: [a-f0-9]{16})?)$/i,
  );
  if (extra) return extra[1].toLowerCase() as Command;
  const feedback = body.match(
    /^@diffbadger\s+(helpful|intentional|false-positive)(?: (.+))?$/i,
  );
  if (feedback)
    return (feedback[1].toLowerCase() +
      (feedback[2] ? " " + feedback[2].slice(0, 600) : "")) as Command;
  const decision = text
    .trim()
    .toLowerCase()
    .match(/^@diffbadger (dismiss|reopen) ([a-f0-9]{16})$/);
  if (decision) return (decision[1] + " " + decision[2]) as Command;
  const m = text
    .toLowerCase()
    .match(/(?:^|\s)@diffbadger\s+(full review|review|pause|resume)\b/);
  return (m?.[1] as Command) ?? null;
}
