// The pull request check: paste a link (or, in a repository, a number) to see
// what happened to a pull request and what DiffBadger would do with it now.
// Opened from the search palette and from a repository's Activity tab.
import { useEffect, useRef, useState } from "react";
import { ExternalLink, GitPullRequest, LoaderCircle, Play } from "lucide-react";
import {
  useStore,
  checkPull,
  githubApprover,
  ago,
  type PullCheck,
  type Repository,
} from "./data.ts";
import { Dialog, Field } from "./ui.tsx";
import { OUTCOME } from "./Triggers.tsx";

const short = (sha: string) => sha.slice(0, 7);

// A repository tab by link: RepoSettings opens the tab named in the hash.
const tabLink = (repoId: string, tab: string) =>
  `#Repositories/${repoId}/${tab}`;

export function PullCheckDialog(props: {
  // A pasted link, checked as soon as the dialog opens.
  url?: string;
  // In a repository, a bare number is a pull request there.
  repo?: Repository;
  onClose: () => void;
  // Review now, with the caller's own toast and Activity handling.
  onReview: (repo: Repository, pr: number) => void;
}) {
  const { repos, providers } = useStore();
  const [text, setText] = useState(props.url ?? "");
  const [result, setResult] = useState<PullCheck | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // Only the latest request may show its answer.
  const latest = useRef(0);

  async function run(value = text) {
    const input = value.trim();
    if (!input) return;
    const number = input.match(/^#?(\d+)$/);
    const target =
      number && props.repo
        ? { repoId: props.repo.id, pr: Number(number[1]) }
        : { url: input };
    const id = ++latest.current;
    setLoading(true);
    setError("");
    // Drop the previous answer, so Review now and the host link cannot act
    // on a pull request that is no longer on screen.
    setResult(null);
    try {
      const answer = await checkPull(target);
      if (id === latest.current) setResult(answer);
    } catch (e) {
      if (id === latest.current) {
        setResult(null);
        setError((e as Error).message);
      }
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (props.url) void run(props.url);
  }, []);

  const repo = result && repos.find((r) => r.id === result.repoId);
  const hasKey = !!repo && providers.some((p) => p.id === repo.providerId);
  const canReview = !!repo && hasKey && result?.state === "open";
  return (
    <Dialog
      title="Check a pull request"
      wide
      onClose={props.onClose}
      footer={
        <>
          {result && repo && (
            <a
              className="small grow check-open"
              href={result.url}
              target="_blank"
              rel="noreferrer"
            >
              Open on {repo.host} <ExternalLink className="tiny" />
            </a>
          )}
          <button className="ghost" onClick={props.onClose}>
            Close
          </button>
          {result && (
            <button
              className="primary"
              disabled={!canReview}
              data-hint={
                !repo
                  ? "That repository was removed"
                  : !hasKey
                    ? "Add an API key for this repository first"
                    : result.state !== "open"
                      ? "The pull request is closed"
                      : githubApprover(repo)
                        ? "Review it now if approved"
                        : "Review it now, ignoring triggers and skip rules"
              }
              onClick={() => {
                if (!repo) return;
                props.onClose();
                props.onReview(repo, result.pr);
              }}
            >
              <Play /> Review now
            </button>
          )}
        </>
      }
    >
      <form
        className="check-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <Field label="Pull request">
          <input
            value={text}
            autoFocus={!props.url}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              props.repo
                ? "A pull request link or number, such as 15"
                : "Paste a pull request link"
            }
            onChange={(e) => setText(e.target.value)}
          />
        </Field>
        <button
          className="ghost small-button"
          type="submit"
          disabled={!text.trim()}
        >
          Check
        </button>
      </form>
      {loading ? (
        <p className="dim pr-pick-loading check-loading" role="status">
          <LoaderCircle className="spin" /> Checking…
        </p>
      ) : error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : result ? (
        <CheckResult
          result={result}
          repo={repo ?? undefined}
          onLeave={props.onClose}
        />
      ) : null}
    </Dialog>
  );
}

function CheckResult(props: {
  result: PullCheck;
  repo?: Repository;
  // A link to a repository tab closes the dialog.
  onLeave: () => void;
}) {
  const { result: c, repo } = props;
  const { icon: Icon, title } = OUTCOME[c.verdict.outcome];
  const last = c.lastReview;
  return (
    <div className="check-panel">
      <p className="check-title">
        <GitPullRequest />
        <span className="ellipsis">
          <span className="dim">#{c.pr}</span> {c.title}
        </span>
      </p>
      {repo && <p className="dim small check-repo">{repo.name}</p>}

      <div className="verdict" data-outcome={c.verdict.outcome} role="status">
        <Icon />
        <div>
          <strong>{title}</strong>
          <p className="small">{c.verdict.reason}</p>
        </div>
        {c.verdict.tab && (
          <a
            className="button ghost small-button"
            href={tabLink(c.repoId, c.verdict.tab)}
            onClick={props.onLeave}
          >
            Open {c.verdict.tab}
          </a>
        )}
      </div>
      {c.job && (
        <p className="notice small">
          {c.job.status === "running"
            ? "A review is running now."
            : Date.parse(c.job.runAfter) > Date.now()
              ? `A review is queued, due ${new Date(c.job.runAfter).toLocaleTimeString()}.`
              : "A review is queued."}
        </p>
      )}

      <dl className="check-facts">
        <div>
          <dt>Author</dt>
          <dd>
            {c.author}
            {c.authorIsBot && <span className="dim"> · bot</span>}
          </dd>
        </div>
        <div>
          <dt>Target branch</dt>
          <dd className="mono">{c.targetBranch}</dd>
        </div>
        <div>
          <dt>Changed lines</dt>
          <dd>
            {c.lines === null ? "Unknown" : c.lines.toLocaleString("en-US")}
            {c.scope === "incremental" && (
              <span className="dim"> since the last review</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Draft</dt>
          <dd>{c.draft ? "Yes" : "No"}</dd>
        </div>
        <div>
          <dt>Labels</dt>
          <dd>{c.labels.length ? c.labels.join(", ") : "None"}</dd>
        </div>
        <div>
          <dt>Head</dt>
          <dd className="mono">{short(c.headSha)}</dd>
        </div>
      </dl>

      {c.notes.length > 0 && (
        <ul className="check-notes">
          {c.notes.map((n, i) => (
            <li key={i} data-warn={n.warn || undefined}>
              {n.text}
              {n.at && <span className="dim"> · {ago(n.at)}</span>}
            </li>
          ))}
        </ul>
      )}

      <h3 className="check-head">Last review</h3>
      {last ? (
        <p className="small">
          <span title={new Date(last.at).toLocaleString()}>{ago(last.at)}</span>
          {last.headSha && (
            <>
              {" "}
              on <span className="mono">{short(last.headSha)}</span>
            </>
          )}
          {" · "}
          {last.status === "superseded"
            ? "Superseded"
            : last.status === "failed"
              ? `Failed: ${last.error ?? "unknown error"}`
              : last.partial
                ? "Partial"
                : last.scope === "summary"
                  ? "Summary only"
                  : last.findings
                    ? `${last.findings} finding${last.findings === 1 ? "" : "s"}`
                    : "No findings"}
          {c.shadow && " · Shadow"}
          {" · "}
          <a href={tabLink(c.repoId, "Activity")} onClick={props.onLeave}>
            Show in Activity
          </a>
        </p>
      ) : (
        <p className="dim small">
          {c.shadow ? "None in shadow mode yet." : "Not reviewed yet."}
        </p>
      )}

      <h3 className="check-head">Events</h3>
      {c.events.length ? (
        <ol className="check-timeline">
          {c.events.map((e) => (
            <li key={e.id}>
              <span className="dim" title={new Date(e.at).toLocaleString()}>
                {ago(e.at)}
              </span>
              <span>
                {e.event}
                <span className="dim">
                  {" · "}
                  {e.outcome === "skipped" ? `Skipped: ${e.detail}` : e.detail}
                </span>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="dim small">
          No events recorded for this pull request yet.
        </p>
      )}
    </div>
  );
}
