// Triggers tab: when a repository's pull requests get reviewed, a tester for
// "would this PR be reviewed?", and the recent trigger history.
import { useEffect, useRef, useState } from "react";
import {
  Zap,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  FileText,
  MessageSquare,
  Clock,
  CircleX,
  CirclePause,
} from "lucide-react";
import {
  useStore,
  ago,
  prUrl,
  decide,
  githubApprover,
  needsApproval,
  triggerSummary,
  fetchRemote,
  BOT_HANDLE,
  type Repository,
  type Settings,
  type PrFacts,
} from "./data.ts";
import { Field, TagInput, SwitchRow, Toggle } from "./ui.tsx";

type Tab = "Triggers" | "Skipping";

export function TriggersTab(props: {
  repo: Repository;
  setS: (change: Partial<Settings>) => void;
  goTab: (tab: Tab) => void;
  // Set by the settings file: shown, but not changeable here.
  locked?: boolean;
}) {
  const { repo, setS } = props;
  const s = repo.settings;
  const approver = githubApprover(repo);
  return (
    <>
      <p className="trigger-summary">
        <Zap />
        <span>{triggerSummary(repo)}</span>
      </p>

      <fieldset className="settings-lock" disabled={props.locked}>
        <section className="card stack">
          <h2>Starting a review</h2>
          <div className="switch-row">
            <div className="switch-row-head">
              <div>
                <strong>Draft pull requests</strong>
                <p className="dim small">
                  Waiting saves a review on work in progress. The review runs
                  when the pull request is marked ready.
                </p>
              </div>
              <Segmented
                value={s.drafts}
                onChange={(drafts) => setS({ drafts })}
                options={[
                  ["wait", "Wait until ready"],
                  ["review", "Review drafts too"],
                ]}
              />
            </div>
          </div>
          <SwitchRow
            title="Only pull requests with a label"
            description="Opt in per pull request instead of reviewing every one. The skip label on the Skipping tab still wins."
            on={!!s.optInLabel || !!approver}
            onChange={(on) =>
              setS({
                optInLabel: on ? "ai-review" : "",
                githubReviewApprover: "",
              })
            }
          >
            <div className="trigger-options">
              <Field label="Opt-in label">
                <LabelInput
                  label="Opt-in label"
                  value={s.optInLabel}
                  onChange={(optInLabel) => setS({ optInLabel })}
                />
              </Field>
              {repo.host === "GitHub" && (
                <Field label="GitHub approver (optional)">
                  <LabelInput
                    label="GitHub approver (optional)"
                    allowEmpty
                    value={approver}
                    onChange={(githubReviewApprover) =>
                      setS({ githubReviewApprover })
                    }
                  />
                  <small>
                    Enter a GitHub username without @. Their pull requests get
                    automatic reviews. Only they can approve others by adding
                    the label.
                  </small>
                </Field>
              )}
            </div>
          </SwitchRow>
          <SwitchRow
            title="Only some target branches"
            description="Review only pull requests into these branches. Use * as a wildcard, e.g. release/*. Off: every target branch."
            on={s.branches.length > 0}
            onChange={(on) => setS({ branches: on ? ["main"] : [] })}
          >
            <TagInput
              mono
              values={s.branches}
              onChange={(branches) => setS({ branches })}
              load={() => fetchRemote(repo, "branches")}
              source={repo.host}
              placeholder="Add a branch, e.g. develop or release/*"
            />
          </SwitchRow>
        </section>

        <section className="card stack">
          <h2>New commits</h2>
          <SwitchRow
            title="Review again on push"
            description="When new commits land on a reviewed pull request. Off: one review per pull request."
            on={s.rereviewOnPush}
            onChange={(rereviewOnPush) => setS({ rereviewOnPush })}
          >
            <div className="trigger-options">
              <Field label="What to review" group>
                <Segmented
                  value={s.rereviewScope}
                  onChange={(rereviewScope) => setS({ rereviewScope })}
                  options={[
                    ["incremental", "Incremental"],
                    ["full", "Whole pull request"],
                  ]}
                />
                <small>
                  {s.rereviewScope === "incremental"
                    ? "Review new commits and recheck affected files. A partial review triggers a full pass on the next push."
                    : "Costs a full review each time, but catches problems between old and new changes."}
                </small>
              </Field>
              <Field label="Wait for pushes to settle" group>
                <Segmented
                  value={String(s.settleMinutes)}
                  onChange={(v) => setS({ settleMinutes: Number(v) })}
                  options={settleOptions(s.settleMinutes)}
                />
                <small>
                  {s.settleMinutes
                    ? `Each push restarts the wait, so a burst of pushes gets one review ${s.settleMinutes} minute${s.settleMinutes === 1 ? "" : "s"} after the last.`
                    : "Every push starts a review right away."}
                </small>
              </Field>
              {s.rereviewScope === "incremental" && (
                <SwitchRow
                  title="Whole pull request after a force push"
                  description="A rebase or force push rewrites history, so 'new commits' no longer means much."
                  on={s.fullOnForcePush}
                  onChange={(fullOnForcePush) => setS({ fullOnForcePush })}
                />
              )}
            </div>
          </SwitchRow>
        </section>

        <section className="card stack">
          <h2>Comment commands</h2>
          <SwitchRow
            title={`${BOT_HANDLE} commands`}
            description="Comment on a pull request to control its review. On GitHub only people with write access can use them, so outside contributors can't run up the bill. Azure DevOps has no such check, so any project member can."
            on={s.commands}
            onChange={(commands) => setS({ commands })}
          >
            <table className="table compact commands">
              <tbody>
                {[
                  [
                    "review",
                    approver
                      ? `Review now, including drafts. Approval by @${approver} still applies.`
                      : "Review now. Works on drafts and without the opt-in label.",
                  ],
                  ["full review", "Review the whole pull request again."],
                  [
                    "dismiss <id>",
                    "Silence a finding while its code stays the same.",
                  ],
                  ["reopen <id>", "Put a finding back on the open list."],
                  ["ask <question>", "Ask about the current change."],
                  [
                    "explain [id]",
                    "Explain a finding. Omit the ID if there is only one.",
                  ],
                  ["suggest [id]", "Suggest a fix without editing code."],
                  ["tests", "Suggest regression tests."],
                  ["summarize", "Summarize the current diff."],
                  [
                    "recheck [id]",
                    "Reassess a finding without changing review history.",
                  ],
                  ...["helpful", "false-positive", "intentional"].map((v) => [
                    v + " [id] [note]",
                    "Record feedback for administrator review.",
                  ]),
                  ["pause", "Stop reviewing this pull request."],
                  ["resume", "Start reviewing this pull request again."],
                ].map(([cmd, what]) => (
                  <tr key={cmd}>
                    <td>
                      <code className="cmd">
                        {BOT_HANDLE} {cmd}
                      </code>
                    </td>
                    <td className="dim">{what}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </SwitchRow>
        </section>
      </fieldset>

      <Tester repo={repo} goTab={props.goTab} />
      <TriggerLog repo={repo} />
    </>
  );
}

const SETTLE_PRESETS = [0, 2, 5, 10, 30];

// The preset waits, plus the current one when a settings file set another.
function settleOptions(current: number): [string, string][] {
  const minutes = SETTLE_PRESETS.includes(current)
    ? SETTLE_PRESETS
    : [...SETTLE_PRESETS, current].sort((a, b) => a - b);
  return minutes.map((m) => [String(m), m ? `${m} min` : "Don't wait"]);
}

// Commits on blur or Enter. An empty label reverts, so the switch stays
// the way to turn it off. A value changed from outside (another
// repository, copied settings, the settings file) replaces the draft unless the
// field has unsaved typing.
export function LabelInput(props: {
  label: string;
  value: string;
  allowEmpty?: boolean;
  onChange: (v: string) => void;
}) {
  const [draft, setDraft] = useState(props.value);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setDraft(props.value);
  }, [props.value]);
  const commit = () => {
    editing.current = false;
    const v = draft.trim();
    if ((v || props.allowEmpty) && v !== props.value) props.onChange(v);
    else setDraft(props.value);
  };
  return (
    <input
      className="mono-input narrow-text"
      value={draft}
      aria-label={props.label}
      onChange={(e) => {
        editing.current = true;
        setDraft(e.target.value);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
      }}
    />
  );
}

function Segmented<T extends string>(props: {
  value: T;
  onChange: (v: T) => void;
  options: [T, string][];
}) {
  return (
    <div className="segmented">
      {props.options.map(([v, label]) => (
        <button
          key={v}
          aria-pressed={props.value === v}
          onClick={() => props.onChange(v)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

// The tester gives the first four; the pull request check all of them.
export const OUTCOME = {
  review: { icon: CircleCheck, title: "Would be reviewed" },
  summary: { icon: FileText, title: "Would get a summary only" },
  wait: { icon: CircleDashed, title: "Would wait" },
  skip: { icon: CircleSlash, title: "Would be skipped" },
  closed: { icon: CircleX, title: "Closed" },
  paused: { icon: CirclePause, title: "Paused" },
  reviewed: { icon: CircleCheck, title: "Already reviewed" },
} as const;

// Runs the same checks as the service against a pull request you describe.
function Tester(props: { repo: Repository; goTab: (tab: Tab) => void }) {
  const { repo } = props;
  const [pr, setPr] = useState<PrFacts>({
    branch: repo.settings.branches[0]?.replace("*", "1.0") ?? "main",
    author: "octocat",
    labels: [],
    draft: false,
    lines: 240,
  });
  const set = (change: Partial<PrFacts>) => setPr({ ...pr, ...change });
  const d = decide(repo, pr);
  const { icon: Icon, title } = OUTCOME[d.outcome];
  return (
    <section className="card">
      <h2>Would it review?</h2>
      <p className="dim small subtitle">
        Describe a pull request to see what happens when it's opened.
      </p>
      <div className="tester">
        <Field label="Target branch">
          <input
            className="mono-input"
            value={pr.branch}
            onChange={(e) => set({ branch: e.target.value.trim() })}
          />
        </Field>
        <Field label="Author">
          <input
            className="mono-input"
            value={pr.author}
            onChange={(e) => set({ author: e.target.value.trim() })}
          />
        </Field>
        <Field label="Changed lines">
          <input
            type="number"
            min={1}
            value={pr.lines}
            onChange={(e) =>
              set({ lines: Math.max(1, Number(e.target.value)) })
            }
          />
        </Field>
        <Field label="Labels" group>
          <TagInput
            values={pr.labels}
            onChange={(labels) => set({ labels })}
            load={() => fetchRemote(repo, "labels")}
            source={repo.host}
            placeholder="Add a label"
          />
        </Field>
        {needsApproval(repo, pr.author) && (
          <Field label="Label added by">
            <input
              className="mono-input"
              value={pr.optInLabelActor ?? ""}
              onChange={(e) => set({ optInLabelActor: e.target.value.trim() })}
            />
          </Field>
        )}
        <Field label="Draft" group>
          <Toggle
            label="Draft"
            on={pr.draft}
            onChange={(draft) => set({ draft })}
          />
        </Field>
      </div>
      <div className="verdict" data-outcome={d.outcome} role="status">
        <Icon />
        <div>
          <strong>{title}</strong>
          <p className="small">{d.reason}</p>
        </div>
        {d.tab && (
          <button
            className="ghost small-button"
            onClick={() => props.goTab(d.tab!)}
          >
            {d.tab === "Triggers" ? "Change it above" : "Open Skipping"}
          </button>
        )}
      </div>
      {repo.settings.commands &&
        !needsApproval(repo, pr.author) &&
        d.outcome !== "review" &&
        repo.enabled && (
          <p className="dim small">
            Someone with write access can still comment{" "}
            <code className="cmd">{BOT_HANDLE} review</code>
            {d.tab === "Triggers" ? "." : ", but the skip rules still apply."}
          </p>
        )}
    </section>
  );
}

const LOG_ICON = {
  reviewed: CircleCheck,
  waiting: CircleDashed,
  skipped: CircleSlash,
  queued: Clock,
  failed: CircleX,
};

function TriggerLog({ repo }: { repo: Repository }) {
  const { events } = useStore();
  const mine = events.filter((e) => e.repoId === repo.id).slice(0, 15);
  return (
    <section className="card">
      <h2>Trigger log</h2>
      <p className="dim small subtitle">
        The latest events on this repository's pull requests in the last 30
        days, and why.
      </p>
      {mine.length === 0 ? (
        <p className="dim">Nothing in the last 30 days.</p>
      ) : (
        <table className="table compact trigger-log">
          <thead>
            <tr>
              <th>Pull request</th>
              <th>Event</th>
              <th>Result</th>
              <th className="num">When</th>
            </tr>
          </thead>
          <tbody>
            {mine.map((e) => {
              const Icon = LOG_ICON[e.outcome];
              return (
                <tr key={e.id}>
                  <td>
                    <a
                      href={prUrl(repo, e.pr)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      #{e.pr}
                    </a>
                  </td>
                  <td>
                    {e.event.includes(BOT_HANDLE) ? (
                      <span className="row">
                        <MessageSquare className="tiny-icon" />
                        {e.event}
                      </span>
                    ) : (
                      e.event
                    )}
                  </td>
                  <td>
                    <span className="log-result" data-outcome={e.outcome}>
                      <Icon />
                      {e.detail}
                    </span>
                  </td>
                  <td className="num dim">{ago(e.at)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
