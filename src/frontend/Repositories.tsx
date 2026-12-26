// Repositories: each repository has one reviewer (key, model, instructions file).
import { useEffect, useState, type ReactNode } from "react";
import { Plus, Copy, CirclePause, CirclePlay, Cpu } from "lucide-react";
import {
  toast,
  useFirstLoad,
  SkeletonHead,
  SkeletonRows,
  StatusChip,
} from "./feedback.tsx";
import { RepoSettings } from "./RepoSettings.tsx";
import { RepoHeader, RepoBar } from "./RepoHeader.tsx";
import {
  useStore,
  saveRepo,
  saveRepoNow,
  addRepo,
  availableRepos,
  startingSkips,
  SETTINGS_FILE,
  BOT_HANDLE,
  defaultSettings,
  lastReviewText,
  spendOf,
  spendText,
  withinDays,
  defaultModel,
  modelOptions,
  modelValue,
  modelTarget,
  modelCost,
  type AvailableRepo,
  type StartingSkips,
  type Connection,
  type Host,
  type Repository,
} from "./data.ts";
import { ConnectButtons } from "./Connections.tsx";
import { Dialog, Field, Empty, SwitchRow } from "./ui.tsx";
import { Choice, type Option } from "./controls.tsx";

export function Repositories() {
  const { repos, providers, reviews } = useStore();
  // The open repository lives in the hash (#Repositories/<id>) so search and Home can link to it.
  const [open, setOpenState] = useState(openFromHash);
  useEffect(() => {
    const on = () => setOpenState(openFromHash());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const setOpen = (id: string | null) => {
    location.hash = id ? "Repositories/" + id : "Repositories";
  };
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const loading = useFirstLoad();
  const ids = repos.map((r) => r.id);
  const picked = selected.filter((s) => ids.includes(s));
  // The bar keeps the last selection for its exit animation, then unmounts.
  const [bar, setBar] = useState<string[]>([]);
  const pickedKey = picked.join();
  useEffect(() => {
    if (picked.length) return setBar(picked);
    const t = setTimeout(() => setBar([]), 160);
    return () => clearTimeout(t);
  }, [pickedKey]);
  // GitHub returns to #Repositories/add after the app is installed.
  useEffect(() => {
    if (open === "add") {
      history.replaceState(null, "", "#Repositories");
      setOpenState(null);
      setAdding(true);
    }
  }, [open]);
  const repo = repos.find((r) => r.id === open);
  // Keyed so another repository starts with fresh tab, filter and draft state.
  if (repo)
    return (
      <RepoDetail key={repo.id} repo={repo} onBack={() => setOpen(null)} />
    );
  if (loading)
    return (
      <>
        <SkeletonHead />
        <SkeletonRows rows={4} cols={5} />
      </>
    );

  const all = picked.length === repos.length && repos.length > 0;
  const toggle = (id: string) =>
    setSelected(
      picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id],
    );
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Repositories</h1>
          <p className="dim">
            Repositories DiffBadger reviews. Reviews post on the pull request.
          </p>
        </div>
        <button
          className="primary"
          disabled={providers.length === 0}
          data-hint={
            providers.length === 0 ? "Add an API key first" : undefined
          }
          onClick={() => setAdding(true)}
        >
          <Plus /> Add repository
        </button>
      </div>
      {providers.length === 0 && (
        <p className="notice">
          Add an API key on <a href="#Providers">Providers</a> before adding a
          repository.
        </p>
      )}
      {repos.length === 0 ? (
        <Empty title="No repositories yet" />
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th className="check">
                <Checkbox
                  label="Select all repositories"
                  checked={all}
                  mixed={picked.length > 0 && !all}
                  onChange={() => setSelected(all ? [] : ids)}
                />
              </th>
              <th>Repository</th>
              <th>Model</th>
              <th className="num">Last review</th>
              <th className="num">Cost, 30 days</th>
              <th className="num">Status</th>
            </tr>
          </thead>
          <tbody>
            {repos.map((r) => {
              const mine = reviews.filter((v) => v.repoId === r.id);
              return (
                <tr
                  key={r.id}
                  onClick={() => setOpen(r.id)}
                  className="link"
                  data-selected={picked.includes(r.id)}
                >
                  <td className="check" onClick={(e) => e.stopPropagation()}>
                    <Checkbox
                      label={"Select " + r.name}
                      checked={picked.includes(r.id)}
                      onChange={() => toggle(r.id)}
                    />
                  </td>
                  <td>
                    <div className="repo-name">
                      <HostBadge host={r.host} />
                      <strong>{r.name}</strong>
                    </div>
                  </td>
                  <td className="mono dim">{r.model}</td>
                  <td className="num dim">
                    {lastReviewText(mine[0], r.addedAt)}
                  </td>
                  <td className="num">
                    {spendText(spendOf(withinDays(mine, 30)))}
                  </td>
                  <td className="num">
                    <RepoStatus repo={r} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {bar.length > 0 && (
        <BulkBar
          ids={bar}
          leaving={!picked.length}
          onClear={() => setSelected([])}
        />
      )}
      {adding && <AddRepo onClose={() => setAdding(false)} />}
    </>
  );
}

function openFromHash() {
  const [page, id] = decodeURIComponent(location.hash.slice(1)).split("/");
  return page === "Repositories" && id ? id : null;
}

export function RepoStatus({ repo }: { repo: Repository }) {
  const { providers, delivery } = useStore();
  if (!providers.some((p) => p.id === repo.providerId))
    return <StatusChip status="warn">No API key</StatusChip>;
  if (repo.hook.status === "failing")
    return (
      <StatusChip status="warn">
        {!delivery.webhooks
          ? `Cannot reach ${repo.host}`
          : `${repo.host === "GitHub" ? "Webhook" : "Service hook"} failing`}
      </StatusChip>
    );
  if (!repo.enabled) return <StatusChip status="paused">Paused</StatusChip>;
  return <StatusChip status="on">Reviewing</StatusChip>;
}

function Checkbox(props: {
  label: string;
  checked: boolean;
  mixed?: boolean;
  onChange: () => void;
}) {
  return (
    <input
      type="checkbox"
      className="checkbox"
      aria-label={props.label}
      checked={props.checked}
      ref={(el) => {
        if (el) el.indeterminate = !!props.mixed;
      }}
      onChange={props.onChange}
    />
  );
}

// Floating bar for acting on several repositories at once.
function BulkBar(props: {
  ids: string[];
  leaving: boolean;
  onClear: () => void;
}) {
  const { repos } = useStore();
  const [dialog, setDialog] = useState<"model" | "copy" | null>(null);
  const n = props.ids.length;
  const noun = n === 1 ? "repository" : "repositories";
  const apply = (
    working: string,
    done: string,
    change: (r: Repository) => Parameters<typeof saveRepo>[1],
  ) =>
    toast.run(working, done, async () => {
      const targets = repos.filter(
        (r) => props.ids.includes(r.id) && Object.keys(change(r)).length,
      );
      const results = await Promise.allSettled(
        targets.map((r) => saveRepoNow(r.id, change(r))),
      );
      const failed = results.flatMap((x, i) =>
        x.status === "rejected"
          ? [`${targets[i].name}: ${(x.reason as Error).message}`]
          : [],
      );
      if (failed.length)
        throw new Error(
          `${failed.length} of ${targets.length} not saved. ${failed[0]}`,
        );
    });
  return (
    <>
      <div
        className="bulk-bar"
        role="toolbar"
        aria-label="Bulk actions"
        data-leaving={props.leaving}
        inert={props.leaving}
      >
        <span className="bulk-count">
          <strong>{n}</strong> selected
        </span>
        <button
          className="ghost"
          onClick={() =>
            apply(`Pausing ${n} ${noun}…`, `Paused ${n} ${noun}`, () => ({
              enabled: false,
            }))
          }
        >
          <CirclePause /> Pause
        </button>
        <button
          className="ghost"
          onClick={() =>
            apply(`Resuming ${n} ${noun}…`, `Resumed ${n} ${noun}`, () => ({
              enabled: true,
            }))
          }
        >
          <CirclePlay /> Resume
        </button>
        <button className="ghost" onClick={() => setDialog("model")}>
          <Cpu /> Change model
        </button>
        <button className="ghost" onClick={() => setDialog("copy")}>
          <Copy /> Copy settings
        </button>
        <button className="ghost dim-text" onClick={props.onClear}>
          Unselect all
        </button>
      </div>
      {dialog === "model" && (
        <BulkModel
          count={n}
          onClose={() => setDialog(null)}
          onApply={(providerId, model) => {
            setDialog(null);
            apply(
              `Switching ${n} ${noun} to ${model}…`,
              `${n} ${noun} now use ${model}`,
              () => ({
                providerId,
                model,
              }),
            );
          }}
        />
      )}
      {dialog === "copy" && (
        <BulkCopy
          count={n}
          sources={repos}
          onClose={() => setDialog(null)}
          onApply={(source) => {
            setDialog(null);
            const targets = repos.filter(
              (r) => props.ids.includes(r.id) && r.id !== source.id,
            );
            const locked = targets.filter(lockedBySettingsFile).length;
            apply(
              `Copying settings to ${n} ${noun}…`,
              `Copied ${source.name}'s settings to ${n} ${noun}` +
                (locked
                  ? `. ${locked} kept the review settings from ${SETTINGS_FILE}.`
                  : ""),
              (r) => (r.id === source.id ? {} : copiedSettings(source, r)),
            );
          }}
        />
      )}
    </>
  );
}

function BulkModel(props: {
  count: number;
  onClose: () => void;
  onApply: (providerId: string, model: string) => void;
}) {
  const { providers } = useStore();
  const [providerId, setProviderId] = useState(providers[0]?.id ?? "");
  const [model, setModel] = useState(defaultModel(providers[0]));
  return (
    <Dialog
      title={`Change model for ${props.count} ${props.count === 1 ? "repository" : "repositories"}`}
      onClose={props.onClose}
      footer={
        <>
          <button className="ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={!providerId || !model.trim()}
            onClick={() => props.onApply(providerId, model.trim())}
          >
            Apply
          </button>
        </>
      }
    >
      <ModelPicker
        providerId={providerId}
        model={model}
        onChange={(p, m) => {
          setProviderId(p);
          setModel(m);
        }}
      />
    </Dialog>
  );
}

export function BulkCopy(props: {
  count: number;
  sources: Repository[];
  onClose: () => void;
  onApply: (source: Repository) => void;
}) {
  const [from, setFrom] = useState(props.sources[0]?.id ?? "");
  const source = props.sources.find((r) => r.id === from);
  return (
    <Dialog
      title="Copy settings"
      onClose={props.onClose}
      footer={
        <>
          <button className="ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={!source}
            onClick={() => source && props.onApply(source)}
          >
            {props.count === 1 ? "Copy settings" : `Copy to ${props.count}`}
          </button>
        </>
      }
    >
      <Field
        group
        label="Copy from"
        hint="Replaces the model, instruction files and every setting on the selected repositories."
      >
        <Choice
          label="Copy from"
          value={from}
          onChange={setFrom}
          options={props.sources.map(repoOption)}
        />
      </Field>
    </Dialog>
  );
}

const lockedBySettingsFile = (r: Repository) => r.settingsFile?.status === "ok";

// What copying one repository's settings onto another changes. A target whose
// settings file is in use keeps its review settings: only the file changes them.
export function copiedSettings(source: Repository, target: Repository) {
  return {
    providerId: source.providerId,
    model: source.model,
    instructionsPath: source.instructionsPath,
    contextPaths: [...source.contextPaths],
    nestedContext: source.nestedContext,
    ...(lockedBySettingsFile(target)
      ? {}
      : { settings: structuredClone(source.settings) }),
  };
}

export function repoOption(r: Repository): Option {
  return { value: r.id, label: r.name, detail: r.host };
}

// Host logos. Paths from Simple Icons (CC0), drawn in currentColor.
const HOST_LOGO: Record<Host, string> = {
  GitHub:
    "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
  "Azure DevOps":
    "M0 8.877L2.247 5.91l8.405-3.416V.022l7.37 5.393L2.966 8.338v8.225L0 15.707zm24-4.45v14.651l-5.753 4.9-9.303-3.057v3.056l-5.978-7.416 15.057 1.798V5.415z",
};

export function HostBadge({ host }: { host: Host }) {
  return (
    <svg
      className="host"
      data-host={host === "GitHub" ? "gh" : "az"}
      viewBox="0 0 24 24"
      role="img"
      aria-label={host}
      data-hint={host}
    >
      <path d={HOST_LOGO[host]} fill="currentColor" />
    </svg>
  );
}

// What a new repository starts with, for the wizard's summary.
const START = defaultSettings();

// Add repositories in three steps: pick repositories, pick the reviewer, then
// confirm what each one starts with.
const keyOf = (r: AvailableRepo) => r.connectionId + ":" + r.externalId;
const STEP_TITLES = ["Repositories", "Reviewer", "Confirm"];

export function AddRepo({ onClose }: { onClose: () => void }) {
  const { providers, repos, connections } = useStore();
  const [step, setStep] = useState(0);
  const [available, setAvailable] = useState<AvailableRepo[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [providerId, setProviderId] = useState(providers[0]?.id ?? "");
  const [model, setModel] = useState(defaultModel(providers[0]));
  const [shadow, setShadow] = useState(false);
  const [copyFrom, setCopyFrom] = useState("");
  const [skips, setSkips] = useState<Record<string, StartingSkips | "failed">>(
    {},
  );
  const [busy, setBusy] = useState(false);
  const connectionKey = connections.map((c) => c.id).join();

  // Load the list, and again when the tab comes back into view: access
  // granted on GitHub in another tab shows up without reopening the dialog.
  useEffect(() => {
    let live = true;
    if (!connectionKey) return setAvailable([]);
    const load = () =>
      availableRepos().then(
        (out) => {
          if (!live) return;
          setAvailable(out.repos);
          setLoadError(out.errors.map((e) => e.error).join(" "));
        },
        // A failed reload keeps the list already shown, so picks made before
        // a trip to GitHub are not lost; only a failed first load is empty.
        (e: Error) =>
          live && (setAvailable((a) => a ?? []), setLoadError(e.message)),
      );
    void load();
    const onShow = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [connectionKey]);

  const open = (available ?? []).filter((r) => !r.added);
  const chosen = open.filter((r) => picked.includes(keyOf(r)));
  const shown = filter.trim()
    ? open.filter((r) =>
        r.name.toLowerCase().includes(filter.trim().toLowerCase()),
      )
    : open;
  const toggle = (k: string) =>
    setPicked((p) => (p.includes(k) ? p.filter((x) => x !== k) : [...p, k]));
  const conn = (id: string) => connections.find((c) => c.id === id);
  const reviewerReady = !!copyFrom || (!!providerId && !!model.trim());
  const source = repos.find((r) => r.id === copyFrom);

  // Read what the picked repositories would start with, once each, in one
  // request when the last step opens.
  useEffect(() => {
    if (step !== 2 || copyFrom) return;
    const missing = chosen.filter((r) => !skips[keyOf(r)]);
    if (!missing.length) return;
    const record = (pick: (r: AvailableRepo) => StartingSkips | "failed") =>
      setSkips((all) => {
        const next = { ...all };
        for (const r of missing) next[keyOf(r)] = pick(r);
        return next;
      });
    startingSkips(missing).then(
      (found) =>
        record((r) => {
          const s = found[keyOf(r)];
          return s && !("error" in s) ? s : "failed";
        }),
      () => record(() => "failed"),
    );
  }, [step, copyFrom, picked.join()]);

  const save = async () => {
    setBusy(true);
    const names = chosen.map((r) => r.name);
    const failedKeys: string[] = [];
    const problems: string[] = [];
    const ok = await toast.run(
      names.length === 1
        ? `Adding ${names[0]}…`
        : `Adding ${names.length} repositories…`,
      names.length === 1
        ? `Added ${names[0]}`
        : `Added ${names.length} repositories`,
      async () => {
        for (const r of chosen) {
          try {
            await addRepo({
              shadow,
              connectionId: r.connectionId,
              externalId: r.externalId,
              ...(copyFrom
                ? { copyFrom }
                : { providerId, model: model.trim() }),
            });
          } catch (e) {
            failedKeys.push(keyOf(r));
            problems.push(`${r.name}: ${(e as Error).message}`);
          }
        }
        if (problems.length)
          throw new Error(`Not added. ${problems.join(" ")}`);
      },
    );
    setBusy(false);
    if (ok) return onClose();
    // The ones that were added drop out of the list; only failures stay
    // picked, so trying again adds nothing twice.
    const addedNow = chosen.map(keyOf).filter((k) => !failedKeys.includes(k));
    setAvailable(
      (list) =>
        list &&
        list.map((r) =>
          addedNow.includes(keyOf(r)) ? { ...r, added: true } : r,
        ),
    );
    setPicked(failedKeys);
  };

  const next = [chosen.length > 0, reviewerReady, true][step];
  const footer =
    connections.length === 0 ? (
      <button className="ghost" onClick={onClose}>
        Cancel
      </button>
    ) : (
      <>
        <span className="wizard-steps dim small">
          Step {step + 1} of 3 · {STEP_TITLES[step]}
        </span>
        {step === 0 ? (
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
        ) : (
          <button className="ghost" onClick={() => setStep(step - 1)}>
            Back
          </button>
        )}
        {step < 2 ? (
          <button
            className="primary"
            disabled={!next}
            onClick={() => setStep(step + 1)}
          >
            Next
          </button>
        ) : (
          <button
            className="primary"
            disabled={busy || !chosen.length}
            onClick={() => void save()}
          >
            {chosen.length === 1
              ? "Add repository"
              : `Add ${chosen.length} repositories`}
          </button>
        )}
      </>
    );

  return (
    <Dialog title="Add repositories" onClose={onClose} footer={footer}>
      {connections.length === 0 ? (
        <>
          <p>
            Connect GitHub or Azure DevOps first. DiffBadger then lists the
            repositories it can see.
          </p>
          <ConnectButtons compact />
        </>
      ) : step === 0 ? (
        <>
          {loadError && <p className="small error-text">{loadError}</p>}
          {available === null ? (
            <p className="dim small loading-line">Loading repositories…</p>
          ) : open.length === 0 ? (
            <p className="dim small">
              {available.length
                ? "Every repository DiffBadger can see is already added."
                : "DiffBadger can't see any repositories yet."}
            </p>
          ) : (
            <>
              {open.length > 6 && (
                <input
                  className="wizard-filter"
                  type="search"
                  aria-label="Filter repositories"
                  placeholder="Filter repositories"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              )}
              <ul className="pick-list" aria-label="Repositories to add">
                {shown.map((r) => (
                  <li key={keyOf(r)}>
                    <label>
                      <input
                        type="checkbox"
                        className="checkbox"
                        checked={picked.includes(keyOf(r))}
                        onChange={() => toggle(keyOf(r))}
                      />
                      <HostBadge
                        host={conn(r.connectionId)?.host ?? "GitHub"}
                      />
                      <span className="grow">{r.name}</span>
                      <span className="dim small">
                        {conn(r.connectionId)?.name}
                      </span>
                    </label>
                  </li>
                ))}
                {shown.length === 0 && (
                  <li className="dim small">No repository matches.</li>
                )}
              </ul>
              {available.some((r) => r.added) && (
                <p className="dim small">
                  {plural(
                    available.filter((r) => r.added).length,
                    "repository",
                    "repositories",
                  )}{" "}
                  already added.
                </p>
              )}
            </>
          )}
          <MoreAccess connections={connections} />
        </>
      ) : step === 1 ? (
        <>
          {repos.length > 0 && (
            <Field
              label="Copy reviewer settings from"
              hint="Optional. Copies the reviewer and every setting."
              group
            >
              <Choice
                label="Copy reviewer settings from"
                value={copyFrom}
                onChange={setCopyFrom}
                options={[
                  {
                    value: "",
                    label: "Start fresh",
                    detail: "Recommended settings",
                  },
                  ...repos.map(repoOption),
                ]}
              />
            </Field>
          )}
          {!copyFrom && (
            <ModelPicker
              providerId={providerId}
              model={model}
              onChange={(p, m) => {
                setProviderId(p);
                setModel(m);
              }}
            />
          )}
        </>
      ) : (
        <>
          <ul className="pick-list summary" aria-label="Repositories to add">
            {chosen.map((r) => {
              const s = skips[keyOf(r)];
              return (
                <li key={keyOf(r)}>
                  <div className="grow">
                    <span className="repo-name">
                      <HostBadge
                        host={conn(r.connectionId)?.host ?? "GitHub"}
                      />
                      {r.name}
                    </span>
                    <p className="dim small">
                      {copyFrom
                        ? `Reviewer and trigger settings copied from ${source?.name ?? "the chosen repository"}.`
                        : !s
                          ? "Reading the repository…"
                          : s === "failed"
                            ? "Could not read the repository: nothing is ignored or skipped yet."
                            : skipsText(s)}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
          <SwitchRow
            title="Shadow mode"
            description="Run reviews in Activity without posting comments. Model charges still apply."
            on={shadow}
            onChange={setShadow}
          />
          {!copyFrom && (
            <div className="wizard-settings small">
              <p>
                <strong>Starts on:</strong> reviews of new pull requests,
                incremental reviews with related rechecks ({START.settleMinutes}{" "}
                minutes after the last push), a full review after a force push,{" "}
                <span className="mono">{BOT_HANDLE}</span> commands, waiting on
                drafts, a summary only for pull requests over{" "}
                {START.largePr.maxLines} lines, and inline plus summary comments
                at {START.minSeverity} severity and up.
              </p>
              <p>
                <strong>Starts off:</strong> the skip label and suggested fixes.
              </p>
              <p className="dim">
                Change any of these later in the repository's settings.
              </p>
            </div>
          )}
          <p className="dim small">
            Open pull requests are not reviewed automatically when you add a
            repository. Use Review now in Activity for any you want reviewed.
          </p>
        </>
      )}
    </Dialog>
  );
}

function skipsText(s: StartingSkips) {
  if (s.settingsFile)
    return `Settings come from its ${SETTINGS_FILE}; they lock in DiffBadger while the file is there.`;
  const files = s.ignorePaths.length
    ? `Ignores ${s.ignorePaths.join(", ")}`
    : "No lockfiles or generated files found to ignore";
  const bots = s.bots.length
    ? `skips pull requests from ${s.bots.join(", ")}`
    : "no dependency bots to skip";
  return `${files}; ${bots}.`;
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

// GitHub shows DiffBadger only the repositories its app was given; Azure
// DevOps shows what the token can read. Point at where to change that.
function MoreAccess({ connections }: { connections: Connection[] }) {
  const github = connections.filter((c) => c.host === "GitHub");
  const azure = connections.some((c) => c.host === "Azure DevOps");
  return (
    <div className="wizard-more small">
      <strong>Don't see a repository?</strong>
      {github.map((c) => (
        <p key={c.id}>
          The GitHub App <span className="mono">{c.name}</span> sees only the
          repositories you gave it.{" "}
          <a href={`${c.url.replace(/\/$/, "")}/installations/new`}>
            Choose repositories on GitHub
          </a>
          . GitHub brings you back here when you save.
        </p>
      ))}
      {azure && (
        <p>
          Azure DevOps lists what the connection's token can read. Give the
          token access to the project, then come back.
        </p>
      )}
    </div>
  );
}

// One dropdown for the key and model ("Key · model"). A key without a model
// list (an OpenAI-compatible endpoint) takes a typed model ID below it.
// `beside` sits next to the dropdown, as the fallback does on the Reviewer tab.
function ModelPicker(props: {
  providerId: string;
  model: string;
  // Estimates use this repository's pull request sizes when it has reviews.
  repoId?: string;
  label?: string;
  beside?: ReactNode;
  onChange: (providerId: string, model: string) => void;
}) {
  // Subscribed so the cost follows new prices and reviews.
  const { providers, reviews, prices } = useStore();
  const label = props.label ?? "Model";
  const provider = providers.find((p) => p.id === props.providerId);
  const typed = !!provider && !provider.models?.length;
  const target = { providerId: props.providerId, model: props.model };
  // The chosen model's cost sits at the end of the dropdown.
  const picker = (
    <Field label={label} group>
      <Choice
        label={label}
        placeholder="Choose a key and model"
        icon={Cpu}
        value={modelValue(providers, target)}
        onChange={(v) => {
          const next = modelTarget(v);
          // A typed-ID key keeps the ID already typed for it.
          const same = next.providerId === props.providerId;
          props.onChange(
            next.providerId,
            next.model || (same && typed ? props.model : ""),
          );
        }}
        options={modelOptions(providers, reviews, props.repoId, {
          keep: target,
        })}
        trailing={modelCost(reviews, props.model, props.repoId, prices)}
      />
    </Field>
  );
  const modelId = typed && (
    <Field label="Model ID">
      <input
        value={props.model}
        placeholder="Model ID"
        onChange={(e) => props.onChange(props.providerId, e.target.value)}
      />
    </Field>
  );
  if (!props.beside)
    return (
      <>
        {picker}
        {modelId}
      </>
    );
  return (
    <div className="two">
      <div>
        {picker}
        {modelId}
      </div>
      {props.beside}
    </div>
  );
}

function RepoDetail(props: { repo: Repository; onBack: () => void }) {
  const { repo } = props;
  const set = (change: Parameters<typeof saveRepo>[1]) =>
    saveRepo(repo.id, change);
  return (
    <>
      <RepoHeader repo={repo} set={set} onBack={props.onBack} />
      <RepoSettings
        repo={repo}
        set={set}
        bar={<RepoBar repo={repo} set={set} onBack={props.onBack} />}
        modelPicker={(beside) => (
          <ModelPicker
            label="Primary model"
            providerId={repo.providerId}
            model={repo.model}
            repoId={repo.id}
            beside={beside}
            onChange={(providerId, model) => set({ providerId, model })}
          />
        )}
      />
    </>
  );
}
