// Analytics: what reviews cost, by model and by repository, over a chosen period.
import { quality } from "../shared/quality.ts";
import React, { useState } from "react";
import { FolderGit2, Download } from "lucide-react";
import { Choice } from "./controls.tsx";
import {
  useStore,
  money,
  spendOf,
  spendText,
  tokens,
  DAY,
  type Repository,
  type Review,
} from "./data.ts";
import { HostBadge, repoOption } from "./Repositories.tsx";
import {
  ChangePill,
  toast,
  useFirstLoad,
  SkeletonHead,
  SkeletonCards,
} from "./feedback.tsx";

const PERIODS = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
];

export function Analytics() {
  const { reviews, repos } = useStore();
  const [showQuality, setQuality] = useState(false);
  const [days, setDays] = useState(30);
  const [repoId, setRepoId] = useState("all");
  const loading = useFirstLoad();

  const since = Date.now() - days * DAY;
  const rows = reviews.filter(
    (v) =>
      Date.parse(v.at) > since && (repoId === "all" || v.repoId === repoId),
  );
  const spend = spendOf(rows);
  const cost = spend.cost;
  const input = rows.reduce((s, v) => s + v.inputTokens, 0);
  const output = rows.reduce((s, v) => s + v.outputTokens, 0);
  const prs = new Set(rows.map((v) => v.repoId + "#" + v.pr)).size;
  const average = perPull(rows);

  const byModel = group(
    rows.flatMap((v) => {
      if (!v.usage?.some((c) => c.model && c.model !== v.model)) return [v];
      const models = new Set(v.usage.map((c) => c.model ?? v.model));
      return Array.from(models, (model) => {
        const calls = v.usage!.filter((c) => (c.model ?? v.model) === model);
        const cost = calls.reduce((sum, c) => sum + (c.cost ?? 0), 0);
        return {
          ...v,
          model,
          cost: v.costKnown ? cost : 0,
          inputTokens: calls.reduce((n, c) => n + c.inputTokens, 0),
          outputTokens: calls.reduce((n, c) => n + c.outputTokens, 0),
        };
      });
    }),
    (v) => v.model,
  );
  const byRepo = group(rows, (v) => v.repoId);

  // The same-length period just before this one, for the trend pills.
  const prior = reviews.filter((v) => {
    const t = Date.parse(v.at);
    return (
      t > since - days * DAY &&
      t <= since &&
      (repoId === "all" || v.repoId === repoId)
    );
  });
  const priorCost = prior.reduce((s, v) => s + v.cost, 0);
  const priorPrs = new Set(prior.map((v) => v.repoId + "#" + v.pr)).size;
  const priorAverage = perPull(prior);
  const priorTokens = prior.reduce(
    (s, v) => s + v.inputTokens + v.outputTokens,
    0,
  );
  const delta = (now: number, before: number) =>
    before ? (now - before) / before : null;
  const period = PERIODS.find((p) => p.days === days)!.label;

  if (loading)
    return (
      <>
        <SkeletonHead />
        <div className="stats">
          <SkeletonCards count={4} h={96} />
        </div>
        <SkeletonCards count={1} h={250} />
      </>
    );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Analytics</h1>
          <p className="dim">
            {showQuality
              ? "Review outcomes, coverage and feedback."
              : "Spend and token use for your reviews."}
          </p>
        </div>
        <button
          className="ghost"
          disabled={!rows.length}
          data-hint={`Download every review in this view as CSV\n${rows.length} rows`}
          onClick={() => {
            exportCsv(rows, repos, `${days}d`);
            toast.done(
              `Exported ${rows.length} review${rows.length === 1 ? "" : "s"}`,
            );
          }}
        >
          <Download /> Export CSV
        </button>
      </div>

      <div className="filters">
        <div className="segmented">
          <button aria-pressed={!showQuality} onClick={() => setQuality(false)}>
            Spend
          </button>
          <button aria-pressed={showQuality} onClick={() => setQuality(true)}>
            Quality
          </button>
        </div>
        <div className="segmented">
          {PERIODS.map((p) => (
            <button
              key={p.days}
              aria-pressed={days === p.days}
              onClick={() => setDays(p.days)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <Choice
          label="Repository"
          icon={FolderGit2}
          value={repoId}
          onChange={setRepoId}
          options={[
            { value: "all", label: "All repositories" },
            ...repos.map(repoOption),
          ]}
        />
      </div>

      {showQuality ? (
        <Quality rows={rows} />
      ) : (
        <>
          <div className="stats">
            <Stat
              label="Spend"
              value={spendText(spend)}
              change={delta(cost, priorCost)}
              detail={`vs the ${period} before`}
            />
            <Stat
              label="Pull requests reviewed"
              value={String(prs)}
              change={delta(prs, priorPrs)}
              neutral
            />
            <Stat
              label="Average per pull request"
              value={averageText(average)}
              change={
                average.priced &&
                priorAverage.priced &&
                !average.unpriced &&
                !priorAverage.unpriced
                  ? delta(
                      average.cost / average.priced,
                      priorAverage.cost / priorAverage.priced,
                    )
                  : null
              }
            />
            <Stat
              label="Tokens"
              value={tokens(input + output)}
              change={delta(input + output, priorTokens)}
              detail={`${tokens(input)} in · ${tokens(output)} out`}
            />
          </div>

          <section className="card">
            <h2>Spend per day</h2>
            <p className="dim small subtitle">
              Cost of every review each day, last {period}
            </p>
            <DailyBars rows={rows} days={days} />
          </section>

          <div className="two-col">
            <section className="card">
              <h2>By model</h2>
              <p className="dim small subtitle">
                Share of spend, last {period}
              </p>
              <Breakdown
                total={cost}
                items={byModel.map((g) => ({
                  name: g.key,
                  label: <ModelName model={g.key} />,
                  ...g,
                }))}
              />
            </section>
            <section className="card">
              <h2>By repository</h2>
              <p className="dim small subtitle">
                Share of spend, last {period}
              </p>
              <Breakdown
                total={cost}
                items={byRepo.map((g) => {
                  const repo = repos.find((r) => r.id === g.key);
                  return {
                    name: repo?.name ?? "Removed repository",
                    label: repo ? (
                      <span className="repo-name">
                        <HostBadge host={repo.host} />
                        {repo.name}
                      </span>
                    ) : (
                      <span className="dim">Removed repository</span>
                    ),
                    ...g,
                  };
                })}
              />
            </section>
          </div>
        </>
      )}
    </>
  );
}

// One row per review, newest first, for a spreadsheet or a finance import.
function exportCsv(rows: Review[], repos: Repository[], period: string) {
  const cell = (v: string | number | boolean) => {
    const text = String(v);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const header = [
    "reviewed_at",
    "repository",
    "host",
    "pull_request",
    "title",
    "model",
    "input_tokens",
    "output_tokens",
    "cost_usd",
    "comments",
    "started_by_hand",
    "shadow",
    "question",
    "fallback",
    "duration_ms",
    "lines_assessed",
    "lines_eligible",
    "status",
    "reasoning_effort",
    "event_to_result_ms",
    "settle_ms",
    "queue_ms",
    "host_ms",
    "analysis_ms",
    "verification_ms",
    "publish_ms",
    "model_calls",
    "cache_hits",
    "cache_misses",
  ];
  const lines = rows.map((v) => {
    const repo = repos.find((r) => r.id === v.repoId);
    return [
      v.at,
      repo?.name ?? "removed",
      repo?.host ?? "",
      v.pr,
      v.title,
      v.model,
      v.inputTokens,
      v.outputTokens,
      v.costKnown ? v.cost.toFixed(4) : "",
      v.findings,
      !!v.manual,
      !!v.shadow,
      !!v.question,
      v.fallbackReason ?? "",
      v.durationMs ?? "",
      v.coverage?.assessed ?? "",
      v.coverage?.eligible ?? "",
      v.status,
      v.effort === undefined ? "" : (v.effort ?? "default"),
      v.metrics?.elapsedMs ?? "",
      v.metrics?.settleMs ?? "",
      v.metrics?.queueMs ?? "",
      v.metrics?.hostMs ?? "",
      v.metrics?.analysisMs ?? "",
      v.metrics?.verificationMs ?? "",
      v.metrics?.publishMs ?? "",
      v.metrics?.calls ?? "",
      v.metrics?.hits ?? "",
      v.metrics?.misses ?? "",
    ]
      .map(cell)
      .join(",");
  });
  const blob = new Blob([[header.join(","), ...lines].join("\n") + "\n"], {
    type: "text/csv",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `diffbadger-usage-${period}-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

type Group = {
  key: string;
  cost: number;
  tokens: number;
  count: number;
  // Reviews without a known price, left out of cost.
  unpriced: number;
};

function group(rows: Review[], key: (v: Review) => string) {
  const map = new Map<string, Group>();
  for (const v of rows) {
    const k = key(v);
    const g = map.get(k) ?? {
      key: k,
      cost: 0,
      tokens: 0,
      count: 0,
      unpriced: 0,
    };
    if (v.costKnown) g.cost += v.cost;
    else g.unpriced += 1;
    g.tokens += v.inputTokens + v.outputTokens;
    g.count += 1;
    map.set(k, g);
  }
  return [...map.values()].sort((a, b) => b.cost - a.cost);
}

function Stat(props: {
  label: string;
  value: string;
  detail?: string;
  change?: number | null;
  // Counts going up are not good or bad, so they get a plain pill.
  neutral?: boolean;
}) {
  return (
    <div className="stat">
      <small>{props.label}</small>
      <div className="row">
        <strong>{props.value}</strong>
        {props.change !== undefined && (
          <span data-neutral={props.neutral}>
            <ChangePill change={props.change} />
          </span>
        )}
      </div>
      {props.detail && <span className="dim small">{props.detail}</span>}
    </div>
  );
}

// Segmented bar plus list: proportion and exact numbers in one card.
// One hue stepped by lightness; past four items the rest fold into "Other".
const STEPS = [1, 0.72, 0.5, 0.32, 0.18];
function Breakdown(props: {
  total: number;
  items: (Group & { name: string; label: React.ReactNode })[];
}) {
  const [hover, setHover] = useState<string | null>(null);
  if (props.items.length === 0)
    return <p className="dim">No reviews in this period.</p>;
  const shown = props.items.slice(0, 4);
  const rest = props.items.slice(4);
  const items = rest.length
    ? [
        ...shown,
        {
          key: "other",
          name: `Other (${rest.length})`,
          label: <span className="dim">Other ({rest.length})</span>,
          cost: rest.reduce((s, i) => s + i.cost, 0),
          tokens: rest.reduce((s, i) => s + i.tokens, 0),
          count: rest.reduce((s, i) => s + i.count, 0),
          unpriced: rest.reduce((s, i) => s + i.unpriced, 0),
        },
      ]
    : shown;
  const share = (c: number) =>
    props.total ? Math.round((c / props.total) * 100) : 0;
  return (
    <div onMouseLeave={() => setHover(null)}>
      <div className="segbar" data-focus={hover !== null}>
        {items.map((i, n) => (
          <span
            key={i.key}
            style={{ flex: i.cost || 0.0001, opacity: STEPS[n] }}
            data-hot={hover === i.key}
            onMouseEnter={() => setHover(i.key)}
            data-hint={`${i.name}\n${costText(i)} · ${share(i.cost)}% of spend\n${i.count} review${i.count === 1 ? "" : "s"} · ${tokens(i.tokens)} tokens`}
          />
        ))}
      </div>
      <div className="table-scroll">
        <table className="table compact breakdown" data-focus={hover !== null}>
          <thead>
            <tr>
              <th />
              <th className="num">Reviews</th>
              <th className="num">Tokens</th>
              <th className="num">Per review</th>
              <th className="num">Cost</th>
              <th className="num">Share</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i, n) => (
              <tr
                key={i.key}
                data-hot={hover === i.key}
                onMouseEnter={() => setHover(i.key)}
              >
                <td>
                  <span className="swatch-label">
                    <i className="swatch" style={{ opacity: STEPS[n] }} />
                    {i.label}
                  </span>
                </td>
                <td className="num">{i.count}</td>
                <td className="num">{tokens(i.tokens)}</td>
                <td className="num dim">
                  {i.count > i.unpriced
                    ? money(i.cost / (i.count - i.unpriced))
                    : "-"}
                </td>
                <td className="num">{costText(i)}</td>
                <td className="num dim">{share(i.cost)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const costText = (g: Group) =>
  spendText({ cost: g.cost, unpriced: g.unpriced, reviews: g.count });

// A router's vendor/model name (anthropic/claude-sonnet-5.5) may wrap after
// the slash; the model part itself stays on one line.
function ModelName({ model }: { model: string }) {
  const slash = model.lastIndexOf("/");
  if (slash < 0) return <span className="mono model-name">{model}</span>;
  return (
    <span className="mono">
      {model.slice(0, slash + 1)}
      <wbr />
      <span className="model-name">{model.slice(slash + 1)}</span>
    </span>
  );
}

// Axis labels with as many decimals as they need to differ: a scale of
// $0.01 has a midpoint of $0.005, which money() would round to $0.01.
function axisMoney(values: number[]) {
  let digits = 2;
  while (digits < 4 && values.some((v) => Number(v.toFixed(digits)) !== v))
    digits++;
  return (v: number) => (v >= 100 ? money(v) : "$" + v.toFixed(digits));
}

// One bar per day. A single series, so no legend; each day column carries a data-hint.
function DailyBars({ rows, days }: { rows: Review[]; days: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const buckets = Array.from({ length: days }, (_, i) => {
    const d = new Date(start.getTime() - (days - 1 - i) * DAY);
    return { day: d, cost: 0, count: 0 };
  });
  for (const v of rows) {
    const t = new Date(v.at);
    t.setHours(0, 0, 0, 0);
    const i = Math.round((t.getTime() - buckets[0].day.getTime()) / DAY);
    if (buckets[i]) {
      buckets[i].cost += v.cost;
      buckets[i].count += 1;
    }
  }
  const max = Math.max(0.01, ...buckets.map((b) => b.cost));
  const nice = niceCeil(max);
  const label = axisMoney([nice, nice / 2]);
  const W = 800;
  const H = 180;
  const gap = days > 60 ? 1 : 2;
  const bw = W / days;
  const fmt = (d: Date) =>
    d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return (
    <div className="chart">
      <div className="chart-axis">
        <span>{label(nice)}</span>
        <span>{label(nice / 2)}</span>
        <span>$0</span>
      </div>
      <div
        className="chart-plot"
        data-focus={hover !== null}
        onMouseLeave={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label="Spend per day"
        >
          <line x1="0" x2={W} y1={H / 2} y2={H / 2} className="grid" />
          <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} className="base" />
          {buckets.map((b, i) => {
            const h = (b.cost / nice) * H;
            return (
              <g
                key={i}
                onMouseEnter={() => setHover(i)}
                data-hint={`${fmt(b.day)}\n${money(b.cost)} spent\n${b.count} review${b.count === 1 ? "" : "s"}`}
              >
                <rect
                  x={i * bw}
                  y={0}
                  width={bw}
                  height={H}
                  fill="transparent"
                />
                <rect
                  className={hover === i ? "mark hot" : "mark"}
                  x={i * bw + gap / 2}
                  y={H - h}
                  width={Math.max(1, bw - gap)}
                  height={h}
                  rx={Math.min(2, (bw - gap) / 2)}
                />
              </g>
            );
          })}
        </svg>
        <div className="chart-x">
          <span>{fmt(buckets[0].day)}</span>
          <span>{fmt(buckets[Math.floor(days / 2)].day)}</span>
          <span>Today</span>
        </div>
      </div>
    </div>
  );
}

function niceCeil(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const seconds = (ms: number | null) =>
  ms === null ? "n/a" : (ms / 1000).toFixed(1) + "s";

function Quality({ rows }: { rows: Review[] }) {
  const { repos, feedback = [] } = useStore();
  const reports = rows.filter((r) => !r.question);
  const groups = new Map<string, Review[]>();
  for (const r of reports) {
    const key = JSON.stringify([
      r.repoId,
      r.model,
      !!r.shadow,
      r.effort === undefined ? "unknown" : r.effort,
    ]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  const all = quality(reports, feedback);
  const rate = (q: ReturnType<typeof quality>) =>
    q.rated ? Math.round((100 * q.falsePositives) / q.rated) + "%" : "n/a";
  return (
    <>
      <div className="stats">
        <Stat
          label="Accepted"
          value={String(all.accepted)}
          detail={
            all.rated + (all.rated === 1 ? " finding rated" : " findings rated")
          }
        />
        <Stat
          label="False positive rate"
          value={rate(all)}
          detail="Among rated findings"
        />
        <Stat
          label="Fixed"
          value={String(all.fixed)}
          detail={all.reopened + " reopened"}
        />
        <Stat
          label="Cost per confirmed defect"
          value={all.perConfirmed === null ? "n/a" : money(all.perConfirmed)}
          detail="Includes failed attempts"
        />
      </div>
      <div className="stats">
        <Stat
          label="Median review time"
          value={seconds(all.medianMs)}
          detail={all.timed + " timed reviews"}
        />
        <Stat
          label="95th percentile"
          value={seconds(all.p95Ms)}
          detail="From event to result"
        />
        <Stat
          label="Context cache hits"
          value={
            all.cacheRate === null
              ? "n/a"
              : Math.round(100 * all.cacheRate) + "%"
          }
          detail={all.cacheReads + " lookups"}
        />
        <Stat
          label="Superseded reviews"
          value={String(all.superseded)}
          detail={
            all.wastedCalls +
            " calls · " +
            all.wastedTokens.toLocaleString() +
            " tokens"
          }
        />
      </div>
      <section className="card stack">
        <h2>Feedback from PR comments</h2>
        <p>
          {all.inferred.helpful} helpful · {all.inferred.falsePositive} false
          positive · {all.inferred.intentional} intentional
        </p>
        <p className="dim small">
          DiffBadger infers these counts from comments about specific findings.
          Explicit ratings replace estimates and determine the metrics above.
        </p>
      </section>
      <section className="card stack">
        <h2>By repository and model</h2>
        <p className="dim small">
          Accepted counts unique findings marked helpful. Intentional changes
          count as rated. Coverage measures changed lines in scope. Questions
          are excluded. Mixed runs use the final model. Median and p95 include
          waiting and publication. Average time covers worker execution.
        </p>
        <div style={{ overflowX: "auto" }}>
          <table className="table compact">
            <thead>
              <tr>
                {[
                  "Repository",
                  "Model",
                  "Effort",
                  "Reviews",
                  "Accepted",
                  "False positive",
                  "Fixed",
                  "Reopened",
                  "Avg time",
                  "Median",
                  "p95",
                  "Coverage",
                  "Cost / confirmed",
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from(groups, ([key, group]) => {
                const v = group[0],
                  q = quality(group, feedback);
                return (
                  <tr key={key}>
                    <td>
                      {repos.find((r) => r.id === v.repoId)?.name ??
                        "Removed repository"}
                      {v.shadow ? " (shadow)" : ""}
                    </td>
                    <td>{v.model}</td>
                    <td>
                      {v.effort === undefined
                        ? "Unknown"
                        : (v.effort ?? "Default")}
                    </td>
                    <td>{q.count}</td>
                    <td>{q.accepted}</td>
                    <td>{rate(q)}</td>
                    <td>{q.fixed}</td>
                    <td>{q.reopened}</td>
                    <td>
                      {q.duration === null
                        ? "n/a"
                        : (q.duration / 1000).toFixed(1) + "s"}
                    </td>
                    <td>{seconds(q.medianMs)}</td>
                    <td>{seconds(q.p95Ms)}</td>
                    <td>
                      {q.coverage === null
                        ? "n/a"
                        : Math.round(q.coverage * 100) + "%"}
                    </td>
                    <td>
                      {q.perConfirmed === null ? "n/a" : money(q.perConfirmed)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!reports.length && <p>No reviews in this period.</p>}
      </section>
    </>
  );
}

// The average cost per pull request, over pull requests whose reviews all
// have a known price. The others are counted, never averaged in as $0.
function perPull(rows: Review[]) {
  const pulls = new Map<string, { cost: number; known: boolean }>();
  for (const v of rows) {
    const key = v.repoId + "#" + v.pr;
    const pull = pulls.get(key) ?? { cost: 0, known: true };
    pull.cost += v.costKnown ? v.cost : 0;
    pull.known &&= v.costKnown;
    pulls.set(key, pull);
  }
  let cost = 0;
  let priced = 0;
  for (const pull of pulls.values())
    if (pull.known) {
      cost += pull.cost;
      priced++;
    }
  return { cost, priced, unpriced: pulls.size - priced };
}

function averageText(a: ReturnType<typeof perPull>) {
  if (!a.priced) return a.unpriced ? "unknown" : "$0.00";
  const value = money(a.cost / a.priced);
  return a.unpriced ? `${value} + ${a.unpriced} unpriced` : value;
}
