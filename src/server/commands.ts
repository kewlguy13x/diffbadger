// Comment commands: @diffbadger review, pause, dismiss, feedback, questions
// and the rest. Each needs write access on the pull request.
import type { HostEvent, ThreadKind } from "./hosts/types.ts";
import type { Feedback } from "../shared/types.ts";
import { parseCommand } from "../shared/triggers.ts";
import { inferFeedback } from "./commentFeedback.ts";
import { mask } from "./insights.ts";
import {
  mayPublish,
  REPLY_MARKER,
  stillCurrent,
  type ServiceContext,
  type StoredRepo,
} from "./context.ts";

const FEEDBACK = ["helpful", "intentional", "false-positive"];
const FOCUSED = ["explain", "suggest", "recheck"];
const QUESTIONS = ["ask", "tests", "summarize"];

// A parsed command as its action, an optional finding ID right after it, and
// the text after both.
function splitCommand(command: string) {
  if (command === "full review") return { action: command, note: "" };
  const [action, ...rest] = command.split(" ");
  const id = rest[0] && /^[a-f0-9]{16}$/i.test(rest[0]) ? rest[0] : undefined;
  return {
    action,
    id: id?.toLowerCase(),
    note: (id ? rest.slice(1) : rest).join(" ").trim(),
  };
}

export async function handleComment(
  ctx: ServiceContext,
  repo: StoredRepo,
  event: HostEvent & { kind: "comment" },
) {
  const { store } = ctx;
  if (!repo.settings.commands || event.actorIsBot) return;
  // Our own summaries and findings come back as comment events, posted
  // under the token owner's name on Azure DevOps.
  if (event.body.includes("<!-- diffbadger:")) return;
  // Azure service hooks omit the file context. Only a known conversation
  // can run commands, even when a file thread belongs to another reviewer.
  if (event.threadId && !event.threadKind) {
    const { publish } = store.pull(repo.id, event.pr);
    const id = event.threadId;
    let kind: ThreadKind;
    if (id === publish.summaryThreadId) kind = "conversation";
    else if (publish.inlineThreads?.[id]) kind = "inline";
    else {
      const client = ctx.clientFor(repo.connectionId);
      const resolved = await client.threadKind?.(
        ctx.refFor(repo),
        event.pr,
        id,
      );
      if (!resolved || !stillCurrent(store, repo)) return;
      kind = resolved;
    }
    event = { ...event, threadKind: kind };
  }
  // Inline replies and comments seen only after merge cannot issue commands.
  const command =
    event.threadKind === "inline" || event.feedbackOnly
      ? null
      : parseCommand(event.body);
  if (!command) return inferFeedback(ctx, repo, event);
  const { action, id, note } = splitCommand(command);
  const client = ctx.clientFor(repo.connectionId);
  const ref = ctx.refFor(repo);
  const facts = await client.getPull(ref, event.pr);
  const reply = async (text: string) => {
    if (mayPublish(store, repo))
      await client.reply(ref, facts, text + REPLY_MARKER);
  };
  const said = `${event.actor} commented @diffbadger ${action === "ask" ? "ask" : mask(command)}`;
  const record = (detail: string) =>
    store.addEvent({
      repoId: repo.id,
      pr: event.pr,
      event: said,
      outcome: "skipped",
      detail,
    });
  const authorized = await client.hasWriteAccess(ref, event.actor);
  if (!stillCurrent(store, repo)) return;
  if (!authorized) {
    record(`${event.actor} does not have write access`);
    // Explain once per person and pull request, not on every attempt.
    const told = `refused:${repo.id}:${event.pr}:${event.actor.toLowerCase()}`;
    if (repo.options?.shadow || store.getMeta(told)) return;
    store.setMeta(told, new Date().toISOString());
    await reply("Only people with write access can use DiffBadger commands.");
    return;
  }

  const feedback = FEEDBACK.includes(action);
  const focused = FOCUSED.includes(action);
  if (feedback || focused || QUESTIONS.includes(action)) {
    if (!repo.enabled) return;
    const { issues } = store.pull(
      repo.id,
      event.pr,
      repo.options?.shadow,
    ).memory;
    const issue = id
      ? issues.find((i) => i.id === id)
      : issues.length === 1
        ? issues[0]
        : undefined;
    if ((feedback || focused) && !issue) {
      await reply("Specify one finding ID from this pull request.");
      return;
    }
    if (feedback && issue) {
      store.recordFeedback({
        repoId: repo.id,
        pr: event.pr,
        id: issue.id,
        title: issue.title,
        path: issue.path,
        actor: event.actor,
        at: new Date().toISOString(),
        shadow: !!repo.options?.shadow,
        verdict: action as Feedback["verdict"],
        note: mask(note),
      });
      record("Feedback recorded for " + issue.id);
      await reply(
        "Feedback recorded for " +
          issue.id +
          ". Only an administrator can change review instructions.",
      );
      return;
    }
    store.queue(
      {
        repoId: repo.id,
        pr: event.pr,
        event: said,
        detail: "Question requested",
      },
      "question",
      0,
      focused ? action + " " + issue!.id : mask(command),
    );
    return;
  }

  if (action === "dismiss" || action === "reopen") {
    const { memory } = store.pull(repo.id, event.pr, repo.options?.shadow);
    const issue = memory.issues.find((i) => i.id === id);
    if (issue) {
      issue.status = action === "dismiss" ? "dismissed" : "open";
      store.setPull(repo.id, event.pr, { memory }, repo.options?.shadow);
    }
    const detail = issue
      ? (action === "dismiss" ? "Dismissed " : "Reopened ") +
        id +
        ". The next review will reflect this decision."
      : "Unknown finding on this pull request.";
    record(detail);
    await reply(detail);
    return;
  }

  if (action === "pause" || action === "resume") {
    const pause = action === "pause";
    store.setPull(repo.id, event.pr, { paused: pause });
    record(
      pause
        ? "Automatic reviews paused on this pull request"
        : "Automatic reviews resumed",
    );
    await reply(
      pause
        ? "Paused automatic reviews on this pull request. Comment `@diffbadger resume` to start again."
        : "Resumed automatic reviews on this pull request.",
    );
    return;
  }

  store.queue(
    {
      repoId: repo.id,
      pr: event.pr,
      event: said,
      detail: "Review requested",
    },
    action === "full review" ? "full" : "command",
  );
}
