import type { Feedback } from "../shared/types.ts";
import type { HostEvent } from "./hosts/types.ts";
import type { StoredRepo, ServiceContext } from "./context.ts";

type Comment = HostEvent & { kind: "comment" };

// Require a clear opening verdict. Ignore questions, conflicting signals,
// quoted replies and code samples instead of trying to infer their author.
export function verdictFor(text: string): Feedback["verdict"] | undefined {
  if (text.length > 4000) return;
  const body = text.trim().replace(/\*\*/g, "");
  if (
    !body ||
    /[?]|^\s*>|```|~~~|\b(?:maybe|possibly|partly|partially|not (?:yet )?fixed|not a false positive|not intentional|not correct|not helpful|not addressed|not confirmed|not sure|but|however)\b/im.test(
      body,
    )
  )
    return;
  const intentional =
    /\b(?:intentional|by design|working as intended|as designed|correct,? and intended)\b/i;
  const invalid =
    /\b(?:false[ -]positive|not a bug|not an issue|cannot happen|can[’']t happen)\b/i;
  const helpful =
    /\b(?:fixed|good catch|nice catch|confirmed|helpful|addressed|correct|you[’']re right)\b/i;
  const start = body.replace(
    /^(?:this (?:is|was) |that[’']s |it[’']s |thanks[,! ]+|yes[,! ]+)/i,
    "",
  );
  if (
    !invalid.test(body) &&
    /^(?:intentional|by design|working as intended|as designed|correct,? and intended)\b/i.test(
      start,
    )
  )
    return "intentional";
  if (
    !intentional.test(body) &&
    !helpful.test(body) &&
    /^(?:a )?(?:false[ -]positive|not a bug|not an issue|cannot happen|can[’']t happen)\b/i.test(
      start,
    )
  )
    return "false-positive";
  if (
    !invalid.test(body) &&
    !intentional.test(body) &&
    !/\bnot\b|n[’']t\b/i.test(body) &&
    /^(?:fixed|good catch|nice catch|confirmed|helpful|addressed|correct|you[’']re right)(?:[.,!:]|$| (?:in|by|and fixed|on|against)\b)/i.test(
      start,
    )
  )
    return "helpful";
}

export async function inferFeedback(
  ctx: ServiceContext,
  repo: StoredRepo,
  event: Comment,
) {
  if (!repo.enabled || repo.options?.shadow || !event.actor) return;
  if (event.body.length > 4000) return;
  const { memory, publish } = ctx.store.pull(repo.id, event.pr);
  if (!memory.issues.length) return;
  const ids = new Set(
    event.body.toLowerCase().match(/\b[a-f0-9]{16}\b/g) ?? [],
  );
  if (ids.size > 1) return;
  const [named] = ids;
  // Without a thread or ID, "fixed" could refer to anyone's comment.
  const addressed = /^\s*@?diffbadger\b[,:]?\s*/i;
  const inline = event.threadKind === "inline" ? event.threadId : undefined;
  const summary =
    event.threadKind === "conversation" &&
    !!event.threadId &&
    event.threadId === publish.summaryThreadId;
  const sole =
    (summary || addressed.test(event.body)) && memory.issues.length === 1
      ? memory.issues[0].id
      : undefined;
  if (!inline && !named && !sole) return;
  const verdict = verdictFor(
    event.body
      .replace(addressed, "")
      .replace(/(?:\bfinding\s+)?`?\b[a-f0-9]{16}\b`?/gi, "")
      .replace(/^\s*[:,-]\s*/, ""),
  );
  if (!verdict) return;
  const client = ctx.clientFor(repo.connectionId);
  const ref = ctx.refFor(repo);
  const current = () => {
    const saved = ctx.store.repo(repo.id);
    return (
      saved?.enabled &&
      !saved.options?.shadow &&
      ctx.effective(saved).settings.commands
    );
  };

  // Older installations stored only the published keys. Recover the roots
  // once from the host, without replaying commands or overwriting a new review.
  let threads = publish.inlineThreads;
  if (inline && !threads && publish.inlineKeys.length) {
    const recovered = await client.findingThreads(ref, event.pr);
    if (!current()) return;
    const fresh = ctx.store.pull(repo.id, event.pr).publish;
    threads = { ...recovered, ...fresh.inlineThreads };
    ctx.store.setPull(repo.id, event.pr, {
      publish: { ...fresh, inlineThreads: threads },
    });
  }
  const thread = inline && threads?.[inline];
  if (inline && (!thread || (named && named !== thread))) return;
  const issue = memory.issues.find((i) => i.id === (thread || named || sole));
  if (!issue || !(await client.hasWriteAccess(ref, event.actor)) || !current())
    return;

  // Keep attribution and the verdict, never the contents of ordinary comments.
  const time = Date.parse(event.createdAt ?? "");
  ctx.store.recordFeedback({
    repoId: repo.id,
    pr: event.pr,
    id: issue.id,
    title: issue.title,
    path: issue.path,
    actor: event.actor,
    shadow: false,
    source: "comment",
    note: "",
    verdict,
    at: new Date(Number.isFinite(time) ? time : Date.now()).toISOString(),
  });
}
