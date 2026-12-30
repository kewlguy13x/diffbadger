// The tabs on a repository page: Reviewer, Triggers, Skipping, Comments, Activity.
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ExternalLink,
  RotateCcw,
  FileText,
  FileX,
  Copy,
  ChevronRight,
  Plus,
  X,
  Cpu,
} from "lucide-react";
import {
  useStore,
  saveRepo,
  useRepoFiles,
  checkSettingsFile,
  saveSettings,
  ago,
  SEVERITIES,
  REASONING_EFFORTS,
  modelOptions,
  modelValue,
  modelTarget,
  modelCost,
  DEFAULT_INSTRUCTIONS_PATH,
  STARTER_INSTRUCTIONS,
  builtInPrompt,
  fileUrl,
  fetchRemote,
  resolveSources,
  nestedContextFiles,
  approxTokens,
  tokens,
  type Source,
  type Files,
  type Repository,
  type Settings,
} from "./data.ts";
import { Field, TagInput, SwitchRow, copyText } from "./ui.tsx";
import { Choice } from "./controls.tsx";
import { TriggersTab, LabelInput } from "./Triggers.tsx";
import { Activity } from "./Activity.tsx";
import { SaveMark, toast } from "./feedback.tsx";
import { useTitleDetail } from "./title.ts";
import { SettingsFileBar } from "./SettingsFile.tsx";

const TABS = [
  "Reviewer",
  "Triggers",
  "Skipping",
  "Comments",
  "Activity",
] as const;
type Tab = (typeof TABS)[number];

function tabFromHash(): Tab | null {
  const named = decodeURIComponent(location.hash.slice(1)).split("/")[2];
  return TABS.find((t) => t === named) ?? null;
}

export function RepoSettings(props: {
  repo: Repository;
  set: (change: Parameters<typeof saveRepo>[1]) => void;
  // The primary model dropdown, with the fallback dropdown beside it.
  modelPicker: (beside: ReactNode) => ReactNode;
  bar: ReactNode;
}) {
  const { repo, set } = props;
  const { providers } = useStore();
  const [tab, setTabState] = useState<Tab>(() => tabFromHash() ?? "Reviewer");
  useTitleDetail(`${tab} · ${repo.name}`);
  // A link can open a tab (#Repositories/<id>/Skipping). The hash then goes
  // back to the repository, so the same link works again.
  useEffect(() => {
    const open = () => {
      const linked = tabFromHash();
      if (!linked) return;
      setTabState(linked);
      history.replaceState(null, "", `#Repositories/${repo.id}`);
    };
    open();
    addEventListener("hashchange", open);
    return () => removeEventListener("hashchange", open);
  }, [repo.id]);
  const { mark, bar, stuck } = useStuck();
  // Switching tabs while the bar is stuck starts the new tab at its top.
  const setTab = (t: Tab) => {
    setTabState(t);
    if (stuck && mark.current && bar.current) {
      const top = parseFloat(getComputedStyle(bar.current).top) || 0;
      scrollTo({
        top: scrollY + mark.current.getBoundingClientRect().top - top,
      });
    }
  };
  const s = repo.settings;
  // While the settings file is in use, the settings on the Triggers, Skipping
  // and Comments tabs come from it and are shown but cannot be changed here.
  const locked = repo.settingsFile?.status === "ok";
  const setS = (change: Partial<Settings>) => {
    if (!locked) saveSettings(repo.id, change);
  };
  // Opening a repository reads its settings file again, so the page shows
  // a file committed since the last review.
  useEffect(() => {
    checkSettingsFile(repo.id).catch(() => {});
  }, [repo.id]);
  const fileTab =
    tab === "Triggers" || tab === "Skipping" || tab === "Comments";
  const keyMissing = !providers.some((p) => p.id === repo.providerId);

  return (
    <>
      <div ref={mark} />
      <div ref={bar} className={stuck ? "tab-bar stuck" : "tab-bar"}>
        <div className="tab-bar-head" inert={!stuck}>
          {props.bar}
        </div>
        <div className="tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
            >
              {t}
            </button>
          ))}
          <SaveMark />
        </div>
      </div>

      {tab === "Reviewer" && (
        <>
          <section className="card">
            <h2>Model</h2>
            <p className="dim small subtitle">
              One model reviews up to four batches. A batch with proposed
              findings gets a second call to verify them. Related source and
              test excerpts from the target commit may be included.
            </p>
            {keyMissing && (
              <p className="notice">
                This repository's API key was removed. Pick another key to
                resume reviews.
              </p>
            )}
            {props.modelPicker(<FallbackModel repo={repo} set={set} />)}
            <ReasoningEffort repo={repo} set={set} />
          </section>
          <ReviewControls key={"options" + repo.id} repo={repo} set={set} />
          <InstructionsCard key={repo.id} repo={repo} set={set} />
        </>
      )}

      {fileTab && <SettingsFileBar repo={repo} />}

      {tab === "Triggers" && (
        <TriggersTab repo={repo} setS={setS} goTab={setTab} locked={locked} />
      )}

      {tab === "Skipping" && (
        <fieldset className="settings-lock" disabled={locked}>
          <section className="card stack">
            <div className="switch-row">
              <div className="switch-row-head">
                <div>
                  <strong>Ignored files</strong>
                  <p className="dim small">
                    Never sent to the model. Starts with the common lockfiles
                    and generated files this repository has.
                  </p>
                </div>
                <button
                  className="ghost small-button"
                  title="Reset to the common lockfiles and generated files found in this repository"
                  onClick={async () => {
                    try {
                      const found = await fetchRemote(repo, "ignore-defaults");
                      setS({ ignorePaths: found.map((f) => f.value) });
                    } catch {
                      toast.fail("Could not read the repository's files");
                    }
                  }}
                >
                  <RotateCcw /> Defaults
                </button>
              </div>
              <div className="switch-row-body">
                <TagInput
                  mono
                  values={s.ignorePaths}
                  onChange={(ignorePaths) => setS({ ignorePaths })}
                  load={() => fetchRemote(repo, "paths")}
                  source={repo.host}
                  placeholder="Add a path glob, e.g. docs/**"
                />
              </div>
            </div>
            <SwitchRow
              title="Skip bot pull requests"
              description="Ignore pull requests opened by these accounts."
              on={s.skipBots}
              onChange={(skipBots) => setS({ skipBots })}
            >
              <TagInput
                mono
                values={s.bots}
                onChange={(bots) => setS({ bots })}
                load={() => fetchRemote(repo, "bots")}
                source={repo.host}
                placeholder="Add an account, e.g. github-actions[bot]"
              />
            </SwitchRow>
            <SwitchRow
              title="Limit large pull requests"
              description="Keep one huge pull request from costing a lot."
              on={s.largePr.enabled}
              onChange={(enabled) =>
                setS({ largePr: { ...s.largePr, enabled } })
              }
            >
              <div className="inline-form">
                <span>Over</span>
                <input
                  type="number"
                  min={100}
                  step={100}
                  className="narrow"
                  value={s.largePr.maxLines}
                  onChange={(e) =>
                    setS({
                      largePr: {
                        ...s.largePr,
                        maxLines: Math.max(1, Number(e.target.value) || 0),
                      },
                    })
                  }
                />
                <span>changed lines:</span>
                <div className="segmented">
                  {(
                    [
                      ["summary", "Summary only"],
                      ["skip", "Skip"],
                    ] as const
                  ).map(([v, label]) => (
                    <button
                      key={v}
                      aria-pressed={s.largePr.action === v}
                      onClick={() =>
                        setS({ largePr: { ...s.largePr, action: v } })
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </SwitchRow>
            <SwitchRow
              title="Skip by label"
              description="A pull request with this label is not reviewed."
              on={s.skipLabel !== ""}
              onChange={(on) => setS({ skipLabel: on ? "no-review" : "" })}
            >
              <LabelInput
                label="Skip label"
                value={s.skipLabel}
                onChange={(skipLabel) => setS({ skipLabel })}
              />
            </SwitchRow>
          </section>
        </fieldset>
      )}

      {tab === "Comments" && (
        <fieldset className="settings-lock" disabled={locked}>
          <section className="card stack">
            <div className="switch-row">
              <strong>Where comments go</strong>
              <div className="mode-cards">
                {(
                  [
                    [
                      "summary",
                      "Summary",
                      "One comment on the pull request with every finding.",
                    ],
                    [
                      "inline",
                      "Inline",
                      "A comment on each line that has a problem.",
                    ],
                    ["both", "Both", "A short summary plus inline comments."],
                  ] as const
                ).map(([v, title, text]) => (
                  <button
                    key={v}
                    aria-pressed={s.commentMode === v}
                    onClick={() => setS({ commentMode: v })}
                  >
                    <strong>{title}</strong>
                    <span className="dim small">{text}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="switch-row two">
              <Field
                label="Most comments per review"
                hint={
                  s.maxComments === 0
                    ? "No inline comments: findings go in the summary."
                    : s.commentMode === "inline"
                      ? "Only the most severe findings are posted."
                      : "Extra findings are listed in the summary."
                }
              >
                <input
                  type="number"
                  min={0}
                  max={50}
                  value={s.maxComments}
                  onChange={(e) =>
                    setS({
                      maxComments: Math.min(
                        50,
                        Math.max(0, Math.round(Number(e.target.value) || 0)),
                      ),
                    })
                  }
                />
              </Field>
              <Field
                label="Lowest severity to post"
                hint="Findings below this stay out of the pull request."
              >
                <div className="segmented">
                  {SEVERITIES.map((v) => (
                    <button
                      key={v}
                      aria-pressed={s.minSeverity === v}
                      onClick={() => setS({ minSeverity: v })}
                    >
                      {v[0].toUpperCase() + v.slice(1)}
                    </button>
                  ))}
                </div>
              </Field>
            </div>
            <SwitchRow
              title="Suggested fixes"
              description="Add a ready-to-apply code suggestion when the fix is clear."
              on={s.suggestFixes}
              onChange={(suggestFixes) => setS({ suggestFixes })}
            />
          </section>
        </fieldset>
      )}

      {tab === "Activity" && <Activity repo={repo} />}
    </>
  );
}

// The files the reviewer reads from the repository, in prompt order: coding agent
// files as project context, then the review instructions file. Nothing is typed
// into the portal; it only chooses which files to read.
function InstructionsCard(props: {
  repo: Repository;
  set: (change: Parameters<typeof saveRepo>[1]) => void;
}) {
  const { repo, set } = props;
  const [path, setPath] = useState(repo.instructionsPath);
  const [adding, setAdding] = useState("");
  // Follow changes made elsewhere, such as "Copy settings from".
  useEffect(() => setPath(repo.instructionsPath), [repo.instructionsPath]);
  const { reviews } = useStore();
  // The server reads these files from the default branch; the list lags a
  // path change by one request.
  const loaded = useRepoFiles(repo);
  const files: Files = loaded.files ?? {};
  const sources = resolveSources(repo, files);
  const instructions = sources[sources.length - 1];
  const total = sources.reduce((n, x) => n + approxTokens(x.text), 0);
  const nested = nestedContextFiles(repo, Object.keys(files));
  const nestedTotal = nested.reduce(
    (n, p) => n + approxTokens(files[p].content),
    0,
  );
  // The preview is built for one recent pull request, since nested files depend on what it changes.
  const recent = reviews.filter((v) => v.repoId === repo.id).slice(0, 10);
  const [prId, setPrId] = useState(recent[0]?.id ?? "");
  const pr = recent.find((v) => v.id === prId) ?? recent[0];
  const forPr = resolveSources(repo, files, pr?.changed ?? []);
  const usedNested = forPr.filter((x) => x.scope && x.status === "found");
  const clean = (p: string) => p.trim().replace(/^\/+/, "");
  const savePath = () => {
    const next = clean(path) || DEFAULT_INSTRUCTIONS_PATH;
    setPath(next);
    if (next !== repo.instructionsPath) set({ instructionsPath: next });
  };
  const addContext = () => {
    const next = clean(adding);
    if (next && !repo.contextPaths.includes(next))
      set({ contextPaths: [...repo.contextPaths, next] });
    setAdding("");
  };
  const copyStarter = async () => {
    try {
      await copyText(STARTER_INSTRUCTIONS);
      toast.done("Starter file copied");
    } catch (e) {
      toast.fail((e as Error).message);
    }
  };
  const prompt = [
    builtInPrompt(repo.settings, repo.nestedContext),
    ...forPr
      .filter((x) => x.status === "found")
      .map((x) => {
        const tag =
          x.role === "context" ? "project_context" : "review_instructions";
        const scope = x.scope ? ` applies_to="${x.scope}"` : "";
        return `<${tag} path="${x.path}"${scope}>\n${x.text}\n</${tag}>`;
      }),
  ].join("\n\n");
  return (
    <section className="card">
      <h2>Instructions</h2>
      <p className="dim small subtitle">
        The reviewer reads these files from each pull request's target branch,
        so a pull request can't change its own instructions.
      </p>
      {loaded.error && (
        <p className="notice warn">
          Could not read files from {repo.host}: {loaded.error}
        </p>
      )}
      {!loaded.files ? (
        <p className="dim small loading-line">
          Reading files from {repo.defaultBranch}…
        </p>
      ) : (
        <>
          <ol className="source-list">
            {sources.map((x) => (
              <SourceRow
                key={x.role + x.path}
                repo={repo}
                source={x}
                onRemove={
                  x.role === "context"
                    ? () =>
                        set({
                          contextPaths: repo.contextPaths.filter(
                            (p) => p !== x.path,
                          ),
                        })
                    : undefined
                }
              />
            ))}
          </ol>
          <p className="dim small source-total">
            {total
              ? `These files add about ${tokens(total)} tokens to every review.`
              : "No files found. Reviews use the built-in prompt only."}
            {repo.nestedContext && nested.length > 0
              ? ` Nested files add up to ${tokens(nestedTotal)} more when a pull request touches their folders.`
              : ""}
          </p>
        </>
      )}

      <SwitchRow
        title="Read nested files in changed folders"
        description={`When a pull request changes files under a folder with its own ${nestableLabel(repo)}, the reviewer reads that file too. The deepest file wins for its folder.`}
        on={repo.nestedContext}
        onChange={(nestedContext) => set({ nestedContext })}
      >
        {nested.length ? (
          <ul className="nested-list">
            {nested.map((p) => (
              <li key={p}>
                <FileText />
                <span className="mono">{p}</span>
                <span className="dim small">
                  applies to {p.slice(0, p.lastIndexOf("/") + 1)} · about{" "}
                  {tokens(approxTokens(files[p].content))} tokens
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="dim small">
            No nested {nestableLabel(repo)} in this repository yet.
          </p>
        )}
      </SwitchRow>

      <div className="two">
        <Field
          label="Review instructions file"
          hint="Read last. Wins where the context files disagree."
        >
          <input
            className="mono-input"
            value={path}
            spellCheck={false}
            onChange={(e) => setPath(e.target.value)}
            onBlur={savePath}
            onKeyDown={(e) => {
              if (e.key === "Enter") savePath();
              if (e.key === "Escape") setPath(repo.instructionsPath);
            }}
          />
        </Field>
        <Field
          label="Add a context file"
          hint="Another file coding agents read, such as .github/copilot-instructions.md."
        >
          <div className="row">
            <input
              className="mono-input"
              value={adding}
              spellCheck={false}
              placeholder="path/to/file.md"
              onChange={(e) => setAdding(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") addContext();
              }}
            />
            <button
              className="ghost small-button"
              disabled={!clean(adding)}
              onClick={addContext}
            >
              <Plus /> Add
            </button>
          </div>
        </Field>
      </div>

      {loaded.files && instructions.status === "missing" && (
        <div className="file-view missing">
          <div className="file-head">
            <FileX />
            <strong>
              No <span className="mono">{repo.instructionsPath}</span> on{" "}
              {repo.defaultBranch}
            </strong>
            <span className="spacer" />
            <button className="ghost small-button" onClick={copyStarter}>
              <Copy /> Copy starter file
            </button>
          </div>
          <p className="dim small">
            Add this file to tell the reviewer what to focus on and what to
            skip. Until then it uses the built-in prompt
            {sources.some((x) => x.role === "context" && x.status === "found")
              ? " and the context files above."
              : " only."}
          </p>
          <pre className="dim">{STARTER_INSTRUCTIONS}</pre>
        </div>
      )}

      <details className="prompt-preview">
        <summary>
          <ChevronRight />
          Review instructions
        </summary>
        <p className="dim small">
          DiffBadger's built-in prompt, filled in from the Comments tab, then
          each file in order. The diff, source excerpts and verification
          requests vary by batch.
        </p>
        {pr ? (
          <div className="preview-pr">
            <Choice
              label="Pull request"
              value={pr.id}
              onChange={setPrId}
              options={recent.map((v) => ({
                value: v.id,
                label: `#${v.pr} ${v.title}`,
                detail: v.changed.join(", "),
              }))}
            />
            <span className="dim small">
              Changes {pr.changed.length} file
              {pr.changed.length === 1 ? "" : "s"}
              {repo.nestedContext
                ? usedNested.length
                  ? ` · adds ${usedNested.map((x) => x.path).join(", ")}`
                  : " · no nested files apply"
                : ""}
            </span>
          </div>
        ) : null}
        <pre>{prompt}</pre>
      </details>
    </section>
  );
}

function SourceRow(props: {
  repo: Repository;
  source: Source;
  onRemove?: () => void;
}) {
  const { repo, source: x } = props;
  const where = repo.host === "GitHub" ? "GitHub" : "Azure DevOps";
  const meta =
    x.status === "missing"
      ? `Not found on ${repo.defaultBranch}`
      : x.status === "duplicate"
        ? `Only imports ${x.imports.join(", ")}, already included`
        : [
            `about ${tokens(approxTokens(x.text))} tokens`,
            x.file?.updatedAt ? `updated ${ago(x.file.updatedAt)}` : "",
            x.imports.length
              ? `skips @${x.imports.join(", @")} (already included)`
              : "",
          ]
            .filter(Boolean)
            .join(" · ");
  return (
    <li data-status={x.status}>
      <details>
        <summary>
          {x.status === "missing" ? <FileX /> : <FileText />}
          <span className="source-name">
            <strong className="mono">{x.path}</strong>
            <span className="dim small">{meta}</span>
          </span>
          <span className="source-role" data-role={x.role}>
            {x.role === "context" ? "Project context" : "Review instructions"}
          </span>
          {x.file && (
            <a
              className="icon-link"
              href={fileUrl(repo, x.path)}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${x.path} in ${where}`}
              data-hint={`Open in ${where}`}
              onClick={(e) => e.stopPropagation()}
            >
              <ExternalLink />
            </a>
          )}
          {props.onRemove && (
            <button
              className="icon"
              aria-label={`Stop reading ${x.path}`}
              data-hint="Stop reading this file"
              onClick={(e) => {
                e.preventDefault();
                props.onRemove!();
              }}
            >
              <X />
            </button>
          )}
        </summary>
        {x.file && <pre>{x.file.content}</pre>}
      </details>
    </li>
  );
}

// "AGENTS.md or CLAUDE.md", from the repository's root context file names.
function nestableLabel(repo: Repository) {
  const names = repo.contextPaths.filter((p) => !p.includes("/"));
  return names.length > 1
    ? names.slice(0, -1).join(", ") + " or " + names[names.length - 1]
    : (names[0] ?? "context file");
}

// True once the tab bar has reached its sticky position under the top bar.
// A zero-height marker sits just above the bar; the bar's own size never moves it.
function useStuck() {
  const mark = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    let frame = 0;
    const check = () => {
      frame = 0;
      if (!mark.current || !bar.current) return;
      const top = parseFloat(getComputedStyle(bar.current).top) || 0;
      setStuck(mark.current.getBoundingClientRect().top <= top + 0.5);
    };
    const queue = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    check();
    addEventListener("scroll", queue, { passive: true });
    addEventListener("resize", queue);
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener("scroll", queue);
      removeEventListener("resize", queue);
    };
  }, []);
  return { mark, bar, stuck };
}

// Same "Key · model" list as the primary, without the primary itself.
function FallbackModel({
  repo,
  set,
}: {
  repo: Repository;
  set: (change: Parameters<typeof saveRepo>[1]) => void;
}) {
  const { providers, reviews, prices } = useStore();
  const options = repo.options ?? {};
  // A fallback whose key was removed still shows, rather than reading as Off.
  const orphan =
    options.fallback &&
    !providers.some((p) => p.id === options.fallback!.providerId)
      ? options.fallback.model
      : null;
  return (
    <Field
      group
      label="Fallback model"
      hint="Allow this key and model to receive review data when the primary is unavailable, rate limited or returns repeated malformed answers. Additional charges may apply."
    >
      <Choice
        label="Fallback model"
        icon={Cpu}
        value={
          orphan !== null ? "removed" : modelValue(providers, options.fallback)
        }
        onChange={(v) =>
          v !== "removed" &&
          set({ options: { fallback: v ? modelTarget(v) : null } })
        }
        trailing={
          options.fallback && orphan === null
            ? modelCost(reviews, options.fallback.model, repo.id, prices)
            : null
        }
        options={[
          { value: "", label: "Off" },
          ...(orphan !== null
            ? [{ value: "removed", label: `Removed key · ${orphan}` }]
            : []),
          ...modelOptions(providers, reviews, repo.id, {
            keep: options.fallback,
            skip: { providerId: repo.providerId, model: repo.model },
            listedOnly: true,
          }),
        ]}
      />
    </Field>
  );
}

function ReasoningEffort({
  repo,
  set,
}: {
  repo: Repository;
  set: (change: Parameters<typeof saveRepo>[1]) => void;
}) {
  const options = repo.options ?? {};
  return (
    <div className="two">
      <Field
        group
        label="Reasoning effort"
        hint="Applies to reviews, verification and answers, on both models. Higher effort can increase cost and time. Choose Provider default if a model rejects this setting."
      >
        <Choice
          label="Reasoning effort"
          value={options.reasoningEffort ?? ""}
          onChange={(v) =>
            set({
              options: {
                reasoningEffort: REASONING_EFFORTS.find((e) => e === v) ?? null,
              },
            })
          }
          options={[
            { value: "", label: "Provider default" },
            ...REASONING_EFFORTS.map((value) => ({
              value,
              label: value[0].toUpperCase() + value.slice(1),
            })),
          ]}
        />
      </Field>
    </div>
  );
}

function ReviewControls({
  repo,
  set,
}: {
  repo: Repository;
  set: (change: Parameters<typeof saveRepo>[1]) => void;
}) {
  const { feedback = [] } = useStore();
  const options = repo.options ?? {};
  const update = (patch: typeof options) => set({ options: patch });
  const notes = feedback.filter((f) => f.repoId === repo.id);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <section className="card">
      <h2>Review controls</h2>
      <SwitchRow
        title="Shadow mode"
        description="Save reviews and answers in Activity without posting to the pull request. Model charges still apply."
        on={!!options.shadow}
        onChange={(shadow) => update({ shadow })}
      />
      <SwitchRow
        title="Linked work"
        description={
          repo.host === "GitHub"
            ? "Send up to three same-repository issues referenced by #number to the model to check acceptance criteria."
            : "Send up to three linked work items from this project to the model to check acceptance criteria."
        }
        on={!!options.linkedItems}
        onChange={(linkedItems) => update({ linkedItems })}
      />
      <SwitchRow
        title="Import diagram"
        description="Include a Mermaid diagram when changed files import each other."
        on={!!options.diagram}
        onChange={(diagram) => update({ diagram })}
      />
      <details className="prompt-preview">
        <summary>
          <ChevronRight />
          Repository conventions · {notes.length} feedback entries
        </summary>
        <p className="small dim">
          Only approved text goes into future reviews. Review each note before
          adding it.
        </p>
        {notes.map((f) => (
          <p
            key={[f.pr, f.id, f.shadow].join(":")}
            style={{ overflowWrap: "anywhere" }}
          >
            <strong>
              #{f.pr} · {f.verdict}
              {f.source === "comment" ? " (inferred from PR comment)" : ""}
            </strong>{" "}
            · {f.actor} · {f.path} · {f.title} {f.shadow ? "(shadow)" : ""}
            <br />
            {f.note}{" "}
            {f.note && (
              <button
                className="ghost small-button"
                onClick={() =>
                  setDraft(
                    [draft ?? options.rules, f.note].filter(Boolean).join("\n"),
                  )
                }
              >
                Add to draft
              </button>
            )}
          </p>
        ))}
        <Field
          label="Review conventions"
          hint="Edit or clear these rules and approve to update this repository."
        >
          <textarea
            rows={4}
            maxLength={4000}
            value={draft ?? options.rules ?? ""}
            onChange={(e) => setDraft(e.target.value)}
          />
        </Field>
        <button
          className="primary"
          disabled={draft === null || draft.length > 4000}
          onClick={() => {
            update({ rules: draft ?? "" });
            setDraft(null);
          }}
        >
          Approve changes
        </button>
      </details>
    </section>
  );
}
