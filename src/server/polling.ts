// Polling: the safety net under webhooks, and in polling mode the only way
// DiffBadger learns about changes. Also keeps webhook health current.
import type { HostEvent } from "./hosts/types.ts";
import {
  errorText,
  isRetryable,
  type ServiceContext,
  type StoredRepo,
} from "./context.ts";

// Polling asks for comments a little older than the last check, to cover
// clock differences with the host, and skips the ones it already handled.
const COMMENT_OVERLAP_MS = 10 * 60_000;

// What polling mode remembers per repository, in meta under poll:{repoId}.
// Missing means polling has not checked the repository yet: the first check
// only takes note of what is already there.
type PollState = {
  floor: string; // comments from before polling began are never acted on
  at: string; // the next comment check starts here, less the overlap
  ids: Record<string, string>; // handled comment id -> createdAt
  closing?: number[]; // one final feedback check even if the PR just merged
  open: number[]; // pull requests open at the last check
};

// Set as soon as a repository is added in webhook mode, before anything can
// poll it, and cleared once its open pull requests have been noted.
export const baselinePendingKey = (repoId: string) =>
  `baseline-pending:${repoId}`;

export function createPolling(
  ctx: ServiceContext & { handleEvent(event: HostEvent): Promise<void> },
) {
  const { store, config, log, clientFor, refFor } = ctx;

  // Webhook mode: until the open pull requests of a new repository have been
  // noted once, the sweep notes them instead of queuing them as new.
  const pendingKey = baselinePendingKey;

  // Mark every open pull request as seen, so adding a repository does not
  // review its whole backlog. Review now covers the ones people want. In
  // polling mode the first check does this, in the same queue as the timer.
  async function baseline(repoId: string) {
    const repo = store.repo(repoId);
    if (!repo) return;
    if (!config.webhooks) return pollOnly(repo);
    store.setMeta(pendingKey(repo.id), new Date().toISOString());
    await takeBaseline(repo);
  }

  async function takeBaseline(repo: StoredRepo) {
    const pulls = await clientFor(repo.connectionId).listOpenPulls(
      refFor(repo),
    );
    if (!store.repo(repo.id)) return;
    for (const p of pulls)
      store.setPull(repo.id, p.number, {
        lastSeenHead: p.headSha,
        seen: { draft: p.draft, labels: p.labels },
      });
    store.deleteMeta(pendingKey(repo.id));
  }

  const pollKey = (repoId: string) => `poll:${repoId}`;
  function readPoll(repoId: string): PollState | null {
    const raw = store.getMeta(pollKey(repoId));
    return raw ? (JSON.parse(raw) as PollState) : null;
  }
  const writePoll = (repoId: string, state: PollState) =>
    store.setMeta(pollKey(repoId), JSON.stringify(state));

  async function pollRepo(repo: StoredRepo) {
    if (!config.webhooks) return pollOnly(repo);
    if (store.getMeta(pendingKey(repo.id))) {
      await takeBaseline(repo);
      return refreshHook(repo);
    }
    const pulls = await clientFor(repo.connectionId).listOpenPulls(
      refFor(repo),
    );
    if (!store.repo(repo.id)) return;
    for (const p of pulls) {
      const state = store.pull(repo.id, p.number, repo.options?.shadow);
      const changed =
        state.lastSeenHead !== p.headSha &&
        !store.waitingReview(repo.id, p.number, !!repo.options?.shadow);
      store.setPull(repo.id, p.number, { lastSeenHead: p.headSha });
      if (!changed || !repo.enabled) continue;
      const pushed = !!state.lastReviewedHead;
      if (pushed && !ctx.effective(repo).settings.rereviewOnPush) continue;
      store.queue(
        {
          repoId: repo.id,
          pr: p.number,
          event: pushed
            ? "New commits found"
            : `Found new pull request by ${p.author}`,
          detail: "Found by polling; the webhook did not arrive",
        },
        pushed ? "pushed" : "opened",
      );
    }
    await refreshHook(repo);
  }

  // One check at a time per repository: the timer, Check now and the first
  // check after adding a repository must not act on the same change twice.
  const checking = new Map<string, Promise<void>>();
  function pollOnly(repo: StoredRepo): Promise<void> {
    const next = (checking.get(repo.id) ?? Promise.resolve())
      .catch(() => {})
      .then(() => pollOnlyNow(repo.id));
    checking.set(repo.id, next);
    void next
      .finally(() => {
        if (checking.get(repo.id) === next) checking.delete(repo.id);
      })
      .catch(() => {});
    return next;
  }

  // Resolves once no check of this repository is running, so removing it
  // cannot race a check that would write its rows back.
  async function idle(repoId: string) {
    while (checking.has(repoId)) await checking.get(repoId)!.catch(() => {});
  }

  // Polling mode: no webhooks arrive, so each check turns what changed since
  // the last one into the events a webhook would have sent.
  async function pollOnlyNow(repoId: string) {
    const repo = store.repo(repoId);
    if (!repo) return; // removed while waiting its turn
    const started = new Date().toISOString();
    const client = clientFor(repo.connectionId);
    const ref = refFor(repo);
    const pulls = await client.listOpenPulls(ref);
    // The repository can be removed while the host answers; write nothing then.
    const gone = () => !store.repo(repo.id);
    const save = (next: PollState) => {
      if (!gone()) writePoll(repo.id, next);
    };
    if (gone()) return;
    const state = readPoll(repo.id);
    const base = {
      connectionId: repo.connectionId,
      repoExternalId: repo.externalId,
    };
    const send = async (event: HostEvent) => {
      try {
        await ctx.handleEvent(event);
      } catch (e) {
        log("poll event failed", { repo: repo.name, error: errorText(e) });
        throw e;
      }
    };
    const quietly = (event: HostEvent) => send(event).catch(() => {});

    for (const p of pulls) {
      const known = store.pull(repo.id, p.number, repo.options?.shadow);
      const pr = { ...base, kind: "pull" as const, pr: p.number };
      const actor = p.author;
      if (known.lastSeenHead === null) {
        // New to DiffBadger. On the first check this is the backlog.
        if (state)
          await quietly({ ...pr, action: "opened", actor, after: p.headSha });
      } else if (state && !state.open.includes(p.number)) {
        await quietly({ ...pr, action: "reopened", actor, after: p.headSha });
      } else {
        if (known.seen?.draft && !p.draft)
          await quietly({ ...pr, action: "ready", actor, after: p.headSha });
        else if (known.lastSeenHead !== p.headSha)
          // Also after a switch from webhooks, when drafts and labels are
          // not known yet but the head is.
          await quietly({
            ...pr,
            action: "pushed",
            actor,
            after: p.headSha,
          });
        if (known.seen) {
          const had = new Set(known.seen.labels.map((l) => l.toLowerCase()));
          for (const label of p.labels)
            if (!had.has(label.toLowerCase()))
              // The list of open pulls doesn't say who added a label.
              await quietly({ ...pr, action: "labeled", actor: "", label });
        }
      }
      if (gone()) return;
      store.setPull(repo.id, p.number, {
        lastSeenHead: p.headSha,
        seen: { draft: p.draft, labels: p.labels },
      });
    }
    const open = pulls.map((p) => p.number);

    if (!state) {
      save({ floor: started, at: started, ids: {}, open });
    } else {
      // Saved before reading comments, so a failure there cannot make the
      // pull requests just noted look reopened next time.
      const closing = [
        ...new Set([...state.open, ...(state.closing ?? [])]),
      ].filter(
        (pr) =>
          !open.includes(pr) && store.pull(repo.id, pr).memory.issues.length,
      );
      const next: PollState = {
        ...state,
        ids: { ...state.ids },
        open,
        closing,
      };
      save(next);
      const since = new Date(
        Math.max(
          Date.parse(state.floor),
          Date.parse(state.at) - COMMENT_OVERLAP_MS,
        ),
      ).toISOString();
      const watched = [...open, ...closing];
      const { comments, truncated, resumeAt } = watched.length
        ? await client.listComments(ref, since, watched)
        : { comments: [], truncated: false, resumeAt: undefined };
      let retryClosing = false;
      for (const c of comments) {
        if (gone()) return;
        if (next.ids[c.id] || Date.parse(c.createdAt) < Date.parse(since))
          continue;
        // Saved before acting, so a crash or redeploy never repeats a reply.
        next.ids[c.id] = c.createdAt;
        save(next);
        try {
          await send({
            ...base,
            kind: "comment",
            pr: c.pr,
            actor: c.actor,
            actorIsBot: c.actorIsBot,
            body: c.body,
            threadId: c.threadId,
            threadKind: c.threadKind,
            createdAt: c.createdAt,
            feedbackOnly: closing.includes(c.pr),
          });
        } catch (e) {
          // A temporary host failure: try again next check. If it lasts, the
          // comment drops out of the window on its own.
          if (isRetryable(e)) {
            if (closing.includes(c.pr)) retryClosing = true;
            delete next.ids[c.id];
            save(next);
          }
        }
      }
      // When the host cut the list short, continue from the last comment read
      // (on any pull request) instead of skipping the rest.
      if (!truncated && !retryClosing) delete next.closing;
      next.at = truncated
        ? (resumeAt ?? comments.at(-1)?.createdAt ?? state.at)
        : started;
      const keepFrom = Date.parse(next.at) - 2 * COMMENT_OVERLAP_MS;
      for (const [id, at] of Object.entries(next.ids))
        if (Date.parse(at) < keepFrom) delete next.ids[id];
      save(next);
    }

    if (store.repo(repo.id))
      store.updateRepo(repo.id, {
        hook: { status: "ok", lastAt: new Date().toISOString() },
      });
  }

  async function refreshHook(repo: StoredRepo) {
    const status = await clientFor(repo.connectionId).hookStatus(refFor(repo));
    const local = repo.hook;
    if (status.status === "unknown") {
      if (local.status === "failing")
        store.updateRepo(repo.id, { hook: { status: "unknown" } });
      return;
    }
    const lastAt =
      [status.lastAt, local.status === "ok" ? local.lastAt : undefined]
        .filter((x): x is string => !!x)
        .sort()
        .pop() ?? undefined;
    store.updateRepo(repo.id, {
      hook: { status: status.status, lastAt, detail: status.detail },
    });
  }

  // Polling mode: record a failed check, keeping the time of the last good one.
  function pollFailed(repo: StoredRepo, e: unknown) {
    const last = store.repo(repo.id)?.hook;
    store.updateRepo(repo.id, {
      hook: {
        status: "failing",
        lastAt: last?.lastAt,
        detail: `Could not check ${repo.host}: ${errorText(e)}`,
      },
    });
  }

  let sweeping = false;
  async function poll() {
    // A slow host can make one sweep outlast the interval; skip, don't stack.
    if (sweeping) return;
    sweeping = true;
    try {
      for (const repo of store.repos()) {
        try {
          await pollRepo(repo);
        } catch (e) {
          log("poll failed", { repo: repo.name, error: errorText(e) });
          if (!config.webhooks) pollFailed(repo, e);
        }
      }
    } finally {
      sweeping = false;
    }
  }

  // Check now, from the portal. Polling mode only.
  async function checkNow(repoId: string) {
    const repo = store.repo(repoId);
    if (!repo) return { ok: false, detail: "The repository was removed" };
    try {
      await pollOnly(repo);
      return { ok: true, detail: `Checked ${repo.host} for changes` };
    } catch (e) {
      pollFailed(repo, e);
      return {
        ok: false,
        detail: `Could not check ${repo.host}: ${errorText(e)}`,
      };
    }
  }

  return { baseline, poll, checkNow, idle, refreshHook };
}
