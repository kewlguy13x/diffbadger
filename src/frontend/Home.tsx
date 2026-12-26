// Home: a summary line and one card per repository.
import { useState } from "react";
import {
  CircleCheck,
  Cpu,
  KeyRound,
  FolderGit2,
  Play,
  Plug,
} from "lucide-react";
import { useStore, ago, DAY, spendOf, spendText, withinDays } from "./data.ts";
import { HostBadge, RepoStatus, AddRepo } from "./Repositories.tsx";
import { AddKey } from "./Providers.tsx";
import { ConnectButtons } from "./Connections.tsx";
import { ReviewNowDialog, runReview } from "./Activity.tsx";
import {
  ChangePill,
  useFirstLoad,
  SkeletonHead,
  SkeletonCards,
} from "./feedback.tsx";

export function Home() {
  const { repos, providers, reviews } = useStore();
  const loading = useFirstLoad();
  const month = withinDays(reviews, 30);
  const spend = spendOf(month);
  const priorSpend = spendOf(withinDays(reviews, 60, 30)).cost;
  const change = priorSpend ? (spend.cost - priorSpend) / priorSpend : null;
  const prs = new Set(month.map((v) => v.repoId + "#" + v.pr)).size;
  const hasKey = (providerId: string) =>
    providers.some((p) => p.id === providerId);
  const active = repos.filter((r) => r.enabled && hasKey(r.providerId));

  const setupDone =
    providers.length > 0 && repos.length > 0 && reviews.length > 0;

  // Spend per day for the last 14 days, oldest first.
  const daily = (repoId: string) => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return Array.from({ length: 14 }, (_, i) => {
      const from = start.getTime() - (13 - i) * DAY;
      return sum(
        reviews.filter((v) => {
          const t = Date.parse(v.at);
          return v.repoId === repoId && t >= from && t < from + DAY;
        }),
        (v) => v.cost,
      );
    });
  };

  const cards = repos
    .map((repo) => {
      const mine = month.filter((v) => v.repoId === repo.id);
      return {
        repo,
        spend: spendOf(mine),
        prs: new Set(mine.map((v) => v.pr)).size,
        last: reviews.find((v) => v.repoId === repo.id),
      };
    })
    .sort((a, b) => b.spend.cost - a.spend.cost);

  if (loading)
    return (
      <>
        <SkeletonHead />
        <div className="repo-cards">
          <SkeletonCards count={4} h={190} />
        </div>
      </>
    );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Home</h1>
          {reviews.length === 0 ? (
            <p className="dim">
              Three steps to your first review. Each takes about a minute.
            </p>
          ) : (
            <p className="summary-strip">
              <span>
                <strong>{spendText(spend)}</strong> last 30 days
              </span>
              <span>
                <strong>{prs}</strong> pull request{prs === 1 ? "" : "s"}
              </span>
              <span>
                <strong>{active.length}</strong> of {repos.length} repos active
              </span>
              {change !== null && (
                <span className="row">
                  <ChangePill change={change} label="Spend change" /> vs the 30
                  days before
                </span>
              )}
            </p>
          )}
        </div>
      </div>

      {!setupDone && <GetStarted />}

      <div className="repo-cards">
        {cards.map(({ repo, spend, prs, last }) => {
          return (
            <a
              className="card repo-card"
              href={"#Repositories/" + repo.id}
              key={repo.id}
            >
              <div className="row">
                <HostBadge host={repo.host} />
                <strong className="grow ellipsis">{repo.name}</strong>
                <RepoStatus repo={repo} />
              </div>
              <div className="repo-card-mid">
                <div>
                  <strong className="big">{spendText(spend)}</strong>
                  <span className="dim small">{prs} PRs in 30 days</span>
                </div>
                <Spark values={daily(repo.id)} />
              </div>
              <div className="row small dim wrap">
                <Cpu />
                <span className="mono">{repo.model}</span>
              </div>
              <div className="small dim ellipsis">
                {last
                  ? `Last: #${last.pr} ${last.title}, ${ago(last.at)}`
                  : "Not reviewed yet"}
              </div>
            </a>
          );
        })}
      </div>
    </>
  );
}

// First-run steps: key, repository, first review. Each step has its own action
// so a new install never has to hunt through the menu.
function GetStarted() {
  const { providers, repos, reviews, connections } = useStore();
  const [open, setOpen] = useState<
    "key" | "connect" | "repo" | "review" | null
  >(null);
  const firstRepo = repos.find((r) =>
    providers.some((p) => p.id === r.providerId),
  );
  const steps = [
    {
      id: "key" as const,
      done: providers.length > 0,
      title: "Add an AI provider key",
      body: "An Anthropic, OpenAI or OpenAI-compatible key. Set spending limits at the provider.",
      action: "Add API key",
      icon: KeyRound,
    },
    {
      id: "connect" as const,
      done: connections.length > 0 || repos.length > 0,
      title: "Connect GitHub or Azure DevOps",
      body: "Create a GitHub App in one click, or give an Azure DevOps token, so DiffBadger can read pull requests and post comments.",
      action: "Connect",
      icon: Plug,
    },
    {
      id: "repo" as const,
      done: repos.length > 0,
      title: "Add a repository",
      body: "Pick a GitHub or Azure DevOps repository and the model that reviews it.",
      action: "Add repository",
      icon: FolderGit2,
    },
    {
      id: "review" as const,
      done: reviews.length > 0,
      title: "Get your first review",
      body: firstRepo
        ? `Open a pull request in ${firstRepo.name}, or review an open one now.`
        : "Open a pull request, or review an open one now.",
      action: "Review a pull request",
      icon: Play,
    },
  ];
  // The first step not done yet is the one to do now.
  const current = steps.find((s) => !s.done)?.id;
  const doneCount = steps.filter((s) => s.done).length;
  return (
    <section className="card get-started">
      <div className="get-started-head">
        <h2>Get started</h2>
        <span className="dim small">
          {doneCount} of {steps.length} done
        </span>
      </div>
      <progress max={steps.length} value={doneCount} />
      <ol>
        {steps.map((s, i) => (
          <li
            key={s.id}
            data-state={s.done ? "done" : s.id === current ? "now" : "later"}
          >
            <span className="step-mark">
              {s.done ? <CircleCheck /> : i + 1}
            </span>
            <div className="grow">
              <strong>{s.title}</strong>
              <p className="dim small">{s.body}</p>
            </div>
            {s.id === current && s.id === "connect" ? (
              <ConnectButtons compact />
            ) : (
              s.id === current && (
                <button
                  className="primary"
                  disabled={s.id === "review" && !firstRepo}
                  onClick={() => setOpen(s.id)}
                >
                  <s.icon /> {s.action}
                </button>
              )
            )}
          </li>
        ))}
      </ol>
      {open === "key" && <AddKey onClose={() => setOpen(null)} />}
      {open === "repo" && <AddRepo onClose={() => setOpen(null)} />}
      {open === "review" && firstRepo && (
        <ReviewNowDialog
          repo={firstRepo}
          onClose={() => setOpen(null)}
          onRun={(pr) => {
            setOpen(null);
            void runReview(firstRepo, pr.pr);
          }}
        />
      )}
    </section>
  );
}

function sum<T>(list: T[], f: (x: T) => number) {
  return list.reduce((s, x) => s + f(x), 0);
}

function Spark({ values }: { values: number[] }) {
  const max = Math.max(0.01, ...values);
  const W = 140;
  const H = 34;
  const step = W / (values.length - 1);
  const points = values.map(
    (v, i) => `${i * step},${H - 2 - (v / max) * (H - 4)}`,
  );
  return (
    <svg
      className="spark"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <polyline points={points.join(" ")} />
    </svg>
  );
}
