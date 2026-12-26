import { signalText } from "../shared/stateSignal.ts";
// Activity tab: this repository's reviews as a feed grouped by day, with the
// pull requests that were skipped or are waiting mixed in, dimmed.
import { useEffect, useState } from "react";
import {
  MessageSquare,
  CircleCheck,
  CircleSlash,
  CircleDashed,
  ChevronRight,
  ExternalLink,
  FileCode,
  Play,
  RotateCw,
  GitPullRequest,
  Wrench,
  CircleX,
  Clock,
  SearchCheck,
} from "lucide-react";
import {
  useStore,
  money,
  DAY,
  spendOf,
  spendText,
  withinDays,
  tokens,
  ago,
  prUrl,
  fileUrl,
  estimate,
  openPullRequests,
  githubApprover,
  reviewNow,
  postedComments,
  type Finding,
  type OpenPr,
  type PostedComments,
  type Repository,
  type Review,
  type TriggerEvent,
} from "./data.ts";
import { Dialog } from "./ui.tsx";
import { Markdown } from "./markdown.tsx";
import { toast } from "./feedback.tsx";
import { PullCheckDialog } from "./PullCheck.tsx";

type Filter = "all" | "comments" | "clean";
type Item =
  | { kind: "review"; at: string; review: Review }
  | { kind: "event"; at: string; event: TriggerEvent };

const PAGE = 20;

function dayLabel(iso: string) {
  const d = new Date(iso);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const t = d.getTime();
  if (t >= start.getTime()) return "Today";
  if (t >= start.getTime() - DAY) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Start a review by hand and report it in a toast. Resolves with the new
// review's id once the server has finished it, or "" when it failed.
export async function runReview(repo: Repository, pr: number) {
  let id = "";
  await toast.run(`Reviewing #${pr}…`, `Reviewed #${pr}`, async () => {
    id = await reviewNow(repo, pr);
  });
  return id;
}

export function Activity({ repo }: { repo: Repository }) {
  const { reviews, events, providers } = useStore();
  const [filter, setFilter] = useState<Filter>("all");
  const [shown, setShown] = useState(PAGE);
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState(false);
  // The review just started by hand opens expanded.
  const [fresh, setFresh] = useState("");
  const hasKey = providers.some((p) => p.id === repo.providerId);
  const run = async (pr: number) => {
    setFilter("all");
    const id = await runReview(repo, pr);
    if (id) setFresh(id);
  };
  const mine = reviews.filter((v) => v.repoId === repo.id);

  const week = mine.filter(
    (v) =>
      !v.question &&
      v.status === "done" &&
      Date.parse(v.at) > Date.now() - 7 * DAY,
  );
  const comments = week.reduce((n, v) => n + v.findings, 0);
  const cleanReview = (v: Review) =>
    v.status === "done" &&
    !v.question &&
    v.findings === 0 &&
    !v.coverage?.partial &&
    !v.progress?.some((i) => i.state === "carried");
  const clean = week.filter(cleanReview).length;

  const items: Item[] = [
    ...mine
      .filter((v) =>
        filter === "comments"
          ? v.findings > 0
          : filter === "clean"
            ? cleanReview(v)
            : true,
      )
      .map((review) => ({ kind: "review" as const, at: review.at, review })),
    // Only "all" shows what wasn't reviewed; reviewed events are the reviews themselves.
    ...(filter === "all"
      ? events
          .filter(
            (e) =>
              e.repoId === repo.id &&
              e.outcome !== "reviewed" &&
              // A failed review already shows as a failed review row.
              e.outcome !== "failed" &&
              // Hide a wait once a later event on the same pull request moved it on.
              !(
                e.outcome === "waiting" &&
                events.some(
                  (x) => x.repoId === repo.id && x.pr === e.pr && x.at > e.at,
                )
              ),
          )
          .map((event) => ({ kind: "event" as const, at: event.at, event }))
      : []),
  ].sort((a, b) => b.at.localeCompare(a.at));

  const page = items.slice(0, shown);
  const groups: { label: string; items: Item[] }[] = [];
  for (const item of page) {
    const label = dayLabel(item.at);
    if (groups[groups.length - 1]?.label !== label)
      groups.push({ label, items: [] });
    groups[groups.length - 1].items.push(item);
  }

  return (
    <>
      <div className="activity-stats">
        <div>
          <small>Reviews, 7 days</small>
          <strong>{week.length}</strong>
        </div>
        <div>
          <small>Verified findings</small>
          <strong>{comments}</strong>
        </div>
        <div>
          <small>No issues found</small>
          <strong>
            {clean}
            <span className="dim small"> of {week.length}</span>
          </strong>
        </div>
        <div>
          <small>Spend, 7 days</small>
          <strong>{spendText(spendOf(withinDays(mine, 7)))}</strong>
        </div>
      </div>

      <section className="card activity">
        <div className="activity-head">
          <h2>Pull requests</h2>
          <button
            className="ghost small-button"
            disabled={!hasKey}
            data-hint={
              hasKey
                ? githubApprover(repo)
                  ? "Review an approved pull request now"
                  : "Review an open pull request now\nIgnores triggers and skip rules"
                : "Add an API key for this repository first"
            }
            onClick={() => setPicking(true)}
          >
            <Play /> Review a pull request
          </button>
          <button
            className="ghost small-button"
            data-hint={
              "Why a pull request was or wasn't reviewed\nBy its link or number"
            }
            onClick={() => setChecking(true)}
          >
            <SearchCheck /> Check a pull request
          </button>
          <span className="spacer" />
          <div className="segmented">
            {(
              [
                ["all", "All"],
                ["comments", "With findings"],
                ["clean", "No issues"],
              ] as [Filter, string][]
            ).map(([v, label]) => (
              <button
                key={v}
                aria-pressed={filter === v}
                onClick={() => {
                  setFilter(v);
                  setShown(PAGE);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {groups.length === 0 ? (
          <p className="dim activity-empty">
            {mine.length ? "Nothing matches this filter." : "No reviews yet."}
          </p>
        ) : (
          groups.map((g) => (
            <div key={g.label} className="activity-day">
              <h3>{g.label}</h3>
              <ul>
                {g.items.map((item) =>
                  item.kind === "review" ? (
                    <ReviewRow
                      key={item.review.id}
                      repo={repo}
                      v={item.review}
                      open={item.review.id === fresh}
                      canRun={hasKey}
                      onRun={run}
                    />
                  ) : (
                    <EventRow
                      key={item.event.id}
                      repo={repo}
                      e={item.event}
                      canRun={hasKey}
                      onRun={run}
                    />
                  ),
                )}
              </ul>
            </div>
          ))
        )}

        {items.length > shown && (
          <button
            className="ghost small-button show-more"
            onClick={() => setShown(shown + PAGE)}
          >
            Show {Math.min(PAGE, items.length - shown)} more
          </button>
        )}
      </section>
      {checking && (
        <PullCheckDialog
          repo={repo}
          onClose={() => setChecking(false)}
          onReview={(_repo, pr) => void run(pr)}
        />
      )}
      {picking && (
        <ReviewNowDialog
          repo={repo}
          onClose={() => setPicking(false)}
          onRun={(pr) => {
            setPicking(false);
            void run(pr.pr);
          }}
        />
      )}
    </>
  );
}

type RowProps = {
  repo: Repository;
  canRun: boolean;
  onRun: (pr: number) => void;
};

function ReviewRow({
  repo,
  v,
  open,
  canRun,
  onRun,
}: RowProps & { v: Review; open: boolean }) {
  const more = v.changed.length - 1;
  const failed = v.status === "failed";
  const superseded = v.status === "superseded";
  const [shown, setShown] = useState(open);
  const posted = usePosted(v, shown);
  const partial = v.coverage?.partial;
  const openCount =
    v.progress?.filter((p) => p.state === "carried").length ?? 0;
  const kind = superseded
    ? "skipped"
    : failed || partial
      ? "failed"
      : v.findings || openCount
        ? "comments"
        : "clean";
  return (
    <li data-fresh={open || undefined}>
      <details
        open={open || undefined}
        onToggle={(e) => e.currentTarget.open && setShown(true)}
      >
        <summary>
          <span className="activity-icon" data-kind={kind}>
            {superseded ? (
              <CircleSlash />
            ) : failed || partial ? (
              <CircleX />
            ) : v.findings || openCount ? (
              <MessageSquare />
            ) : (
              <CircleCheck />
            )}
          </span>
          <span className="activity-main">
            <span className="activity-title">
              <span className="dim">#{v.pr}</span> {v.title}
            </span>
            <span className="activity-sub">
              <span>
                {superseded
                  ? "Review superseded"
                  : failed
                    ? "Review failed"
                    : v.question
                      ? "Question"
                      : partial
                        ? "Partial review"
                        : v.findings
                          ? plural(v.findings, "finding")
                          : openCount
                            ? openCount + " still open"
                            : v.progress?.length || v.scope === "incremental"
                              ? "No new findings"
                              : "No issues"}
              </span>
              {v.shadow && <strong>Shadow</strong>}
              {v.fallbackReason && <span>Fallback</span>}
              {v.manual && <span>On request</span>}
              {v.scope === "incremental" && <span>Incremental</span>}
              {v.changed[0] && (
                <span className="activity-path">
                  <span className="mono">{v.changed[0]}</span>
                  {more > 0 && <span className="mono"> +{more}</span>}
                </span>
              )}
            </span>
          </span>
          <span className="activity-end">
            <span className="num">{v.costKnown ? money(v.cost) : "n/a"}</span>
            <span className="dim small">{ago(v.at)}</span>
          </span>
          <ChevronRight className="activity-chevron" />
        </summary>
        <div className="activity-detail">
          {v.metrics && (
            <p className="dim small">
              Event to result {(v.metrics.elapsedMs / 1000).toFixed(1)}s ·
              Settle {v.metrics.settleMs} ms · Queue {v.metrics.queueMs} ms ·
              Host reads {v.metrics.hostMs} ms · Analysis {v.metrics.analysisMs}{" "}
              ms · Verification {v.metrics.verificationMs} ms · Publish{" "}
              {v.metrics.publishMs} ms · {plural(v.metrics.calls, "model call")}{" "}
              · {v.metrics.hits}/{v.metrics.hits + v.metrics.misses} cache hits
            </p>
          )}
          {v.question && <strong>{v.question}</strong>}
          {posted ? (
            <PostedView repo={repo} posted={posted} shadow={v.shadow} />
          ) : (
            <SummaryView repo={repo} v={v} />
          )}
          <dl>
            <div>
              <dt>Model</dt>
              <dd className="mono">{v.model}</dd>
            </div>
            {v.usage?.length ? (
              <div>
                <dt>Responses</dt>
                <dd>{plural(v.usage.length, "model response")}</dd>
              </div>
            ) : null}
            <div>
              <dt>Tokens</dt>
              <dd>
                {tokens(v.inputTokens)} in · {tokens(v.outputTokens)} out
              </dd>
            </div>
            <div>
              <dt>Cost</dt>
              <dd
                data-hint={
                  v.costKnown
                    ? undefined
                    : "DiffBadger has no price for this model"
                }
              >
                {v.costKnown ? money(v.cost) : "Unknown"}
              </dd>
            </div>
            <div>
              <dt>Reviewed</dt>
              <dd>{new Date(v.at).toLocaleString()}</dd>
            </div>
          </dl>
          <ul className="activity-files">
            {v.changed.map((f) => (
              <li key={f}>
                <FileCode />
                <span className="mono">{f}</span>
              </li>
            ))}
          </ul>
          <div className="activity-actions">
            <a
              className="small"
              href={prUrl(repo, v.pr)}
              target="_blank"
              rel="noreferrer"
            >
              Open pull request on {repo.host} <ExternalLink className="tiny" />
            </a>
            <span className="spacer" />
            <button
              className="ghost small-button"
              disabled={!canRun}
              data-hint="Review this pull request again with the current settings"
              onClick={() => onRun(v.pr)}
            >
              <RotateCw /> {failed ? "Try again" : "Review again"}
            </button>
          </div>
        </div>
      </details>
    </li>
  );
}

// The comments a review posted, loaded the first time its row is opened.
// Null until then, and for reviews from before DiffBadger kept them.
function usePosted(v: Review, shown: boolean) {
  const [posted, setPosted] = useState<PostedComments | null>(null);
  const wanted = shown && v.status === "done";
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    postedComments(v.id).then(
      (p) => live && setPosted(p),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [v.id, wanted]);
  return posted;
}

// The review as the pull request shows it: the summary comment and each
// comment on a changed line, in the host's own formatting.
function PostedView({
  repo,
  posted,
  shadow,
}: {
  repo: Repository;
  posted: PostedComments;
  shadow?: boolean;
}) {
  return (
    <div className="posted">
      {shadow && (
        <p className="dim small">
          Shadow mode: these comments were not posted on the pull request.
        </p>
      )}
      {posted.summary ? (
        <section className="posted-comment" aria-label="Summary comment">
          <div className="posted-head">
            <MessageSquare /> Summary comment
          </div>
          <Markdown text={posted.summary} />
        </section>
      ) : (
        <p className="dim small">No summary comment was posted.</p>
      )}
      {posted.inline.map((c) => (
        <section
          key={c.path + ":" + c.line}
          className="posted-comment"
          aria-label={`Comment on ${c.path} line ${c.line}`}
        >
          <div className="posted-head">
            <a
              className="mono"
              href={fileUrl(repo, c.path, c.line)}
              target="_blank"
              rel="noreferrer"
            >
              {c.path}:{c.line}
            </a>
          </div>
          <Markdown text={c.body} />
        </section>
      ))}
    </div>
  );
}

// Reviews without posted comments (older ones and failures), summarized from
// the stored fields.
function SummaryView({ repo, v }: { repo: Repository; v: Review }) {
  const failed = v.status === "failed";
  const partial = v.coverage?.partial;
  return (
    <>
      {v.summary && (
        <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          {v.summary}
        </p>
      )}
      {v.insights?.signals.map((s, i) => (
        <p key={i}>
          {s.path} · {signalText(s)}
        </p>
      ))}
      {v.insights?.testGap && (
        <p>Source changed without corresponding test changes in this scope.</p>
      )}
      {v.fallbackReason && (
        <p>
          Fallback used. {v.fallbackReason}. Responses from{" "}
          {[...new Set(v.usage?.map((u) => u.model))].join(", ")}
        </p>
      )}
      {v.durationMs !== undefined && (
        <p className="dim small">{(v.durationMs / 1000).toFixed(1)} seconds</p>
      )}
      {v.coverage && (
        <div style={{ overflowWrap: "anywhere" }}>
          <strong>{partial ? "Partial review" : "Coverage"}</strong> ·{" "}
          {v.coverage.assessed} of {v.coverage.eligible} changed lines in scope
          · {v.coverage.batches}{" "}
          {v.coverage.batches === 1 ? "batch" : "batches"} ·{" "}
          {plural(v.usage?.length ?? 0, "model response")}
          {v.coverage.gaps.map((g) => (
            <p key={g}>{g}</p>
          ))}
          {v.progress?.map((item) => (
            <p key={item.id}>
              <code>{item.id}</code> ·{" "}
              {item.state === "carried" ? "still open" : item.state} ·{" "}
              {item.path}:{item.line} · {item.title}
            </p>
          ))}
        </div>
      )}
      {v.status === "superseded" ? (
        <p>{v.error}</p>
      ) : failed ? (
        <p className="finding-failed">
          <CircleX /> {v.error ?? "The review failed."}
        </p>
      ) : v.question ? null : v.comments.length > 0 ? (
        <ol className="finding-list">
          {v.comments.map((f, i) => (
            <FindingItem shadow={v.shadow} key={i} repo={repo} f={f} />
          ))}
        </ol>
      ) : partial || v.progress?.length || v.scope === "incremental" ? (
        <p>No confirmed findings in this pass.</p>
      ) : (
        <p className="finding-clean">
          <CircleCheck /> No issues found in{" "}
          {plural(v.changed.length, "changed file")}.
        </p>
      )}
    </>
  );
}

// One posted comment: severity, where it is, what is wrong and the suggested fix.
function FindingItem({
  repo,
  f,
  shadow,
}: {
  shadow?: boolean;
  repo: Repository;
  f: Finding;
}) {
  return (
    <li className="finding">
      <div className="finding-head">
        <span className="sev" data-sev={f.severity}>
          {f.severity}
        </span>
        <strong>{f.title}</strong>
        {f.id && (
          <span className="dim small">
            {f.state} · <code>{f.id}</code>
          </span>
        )}
        {f.applicable && !shadow && f.posted === "inline" && (
          <span>Applicable suggestion</span>
        )}
        {!shadow && f.posted === "summary" && (
          <span className="dim small" data-hint="Posted in the summary comment">
            in summary
          </span>
        )}
        <a
          className="finding-where mono"
          href={fileUrl(repo, f.path, f.line)}
          target="_blank"
          rel="noreferrer"
        >
          {f.path}:{f.line}
        </a>
      </div>
      <p>
        <Code text={f.body} />
      </p>
      {f.fix && (
        <div className="finding-fix">
          <small>
            <Wrench /> Suggested fix
          </small>
          <pre>{f.fix}</pre>
        </div>
      )}
    </li>
  );
}

// Render `backticks` in comment text as inline code.
function Code({ text }: { text: string }) {
  return (
    <>
      {text
        .split("`")
        .map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}
    </>
  );
}

// Pick one of the repository's open pull requests and review it now.
export function ReviewNowDialog(props: {
  repo: Repository;
  onClose: () => void;
  onRun: (pr: OpenPr) => void;
}) {
  const { reviews } = useStore();
  const [prs, setPrs] = useState<OpenPr[] | null>(null);
  const [pick, setPick] = useState<number | null>(null);
  const [error, setError] = useState("");
  // The repository object changes on every refresh; only another repository
  // needs its pull requests read again.
  useEffect(() => {
    let live = true;
    openPullRequests(props.repo).then(
      (list) => {
        if (!live) return;
        setPrs(list);
        // Keep a pick the user already made if that pull request is still open.
        setPick((current) =>
          current !== null && list.some((p) => p.pr === current)
            ? current
            : (list[0]?.pr ?? null),
        );
      },
      (e: Error) => {
        if (!live) return;
        setPrs([]);
        setError(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [props.repo.id]);
  const cost = estimate(reviews, props.repo.model, props.repo.id);
  const chosen = prs?.find((p) => p.pr === pick);
  return (
    <Dialog
      title="Review a pull request"
      onClose={props.onClose}
      footer={
        <>
          <span className="dim small grow">
            {cost
              ? `About ${money(cost.perPr)} with ${props.repo.model}`
              : props.repo.model}
          </span>
          <button className="ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={!chosen}
            onClick={() => chosen && props.onRun(chosen)}
          >
            {chosen ? `Review #${chosen.pr}` : "Review"}
          </button>
        </>
      }
    >
      <p className="dim small">
        Open pull requests on {props.repo.host}.{" "}
        {githubApprover(props.repo)
          ? `Pull requests by anyone other than @${githubApprover(props.repo)} still need their approval label.`
          : "A review you start here ignores triggers and skip rules."}
      </p>
      {prs === null ? (
        <p className="dim pr-pick-loading">Loading from {props.repo.host}…</p>
      ) : error ? (
        <p className="form-error">{error}</p>
      ) : prs.length === 0 ? (
        <p className="dim">No open pull requests.</p>
      ) : (
        <div className="pr-pick" role="radiogroup" aria-label="Pull request">
          {prs.map((p) => (
            <button
              key={p.pr}
              role="radio"
              aria-checked={pick === p.pr}
              onClick={() => setPick(p.pr)}
              onDoubleClick={() => props.onRun(p)}
              data-hint={
                reviews.find((v) => v.repoId === props.repo.id && v.pr === p.pr)
                  ? "Reviewed before. Reviews every change again."
                  : undefined
              }
            >
              <GitPullRequest />
              <span className="pr-pick-main">
                <span className="ellipsis">
                  <span className="dim">#{p.pr}</span> {p.title}
                </span>
                <span className="dim small">
                  {p.author} · <span className="mono">{p.branch}</span>
                  {p.draft ? " · draft" : ""}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
    </Dialog>
  );
}

// A pull request that wasn't reviewed (yet): shown dimmed with the reason.
function EventRow({ repo, e, canRun, onRun }: RowProps & { e: TriggerEvent }) {
  return (
    <li className="activity-event">
      <div className="activity-event-row">
        <span className="activity-icon" data-kind={e.outcome}>
          {e.outcome === "waiting" ? (
            <CircleDashed />
          ) : e.outcome === "queued" ? (
            <Clock />
          ) : (
            <CircleSlash />
          )}
        </span>
        <span className="activity-main">
          <a
            className="activity-title"
            href={prUrl(repo, e.pr)}
            target="_blank"
            rel="noreferrer"
          >
            <span className="dim">#{e.pr}</span> {e.event}
          </a>
          <span className="activity-sub">
            <span>
              {e.outcome === "skipped" ? `Skipped: ${e.detail}` : e.detail}
            </span>
          </span>
        </span>
        <button
          className="ghost small-button activity-run"
          disabled={!canRun}
          data-hint={
            githubApprover(repo)
              ? "Review it now if approved"
              : "Review it now, ignoring triggers and skip rules"
          }
          onClick={() => onRun(e.pr)}
        >
          {e.outcome === "skipped" && !githubApprover(repo)
            ? "Review anyway"
            : "Review now"}
        </button>
        <span className="activity-end">
          <span className="dim small">{ago(e.at)}</span>
        </span>
        <span className="activity-chevron" />
      </div>
    </li>
  );
}
