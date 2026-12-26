// Repository page header: back link, then a card with the name, status, a pause
// button, the actions menu and four stats.
import { useId, useRef, useState } from "react";
import {
  ArrowLeft,
  Ellipsis,
  ExternalLink,
  Copy,
  Trash2,
  CircleCheck,
  CirclePause,
  Webhook,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import {
  useStore,
  saveRepo,
  saveRepoNow,
  removeRepo,
  SETTINGS_FILE,
  testHook,
  ago,
  lastReviewText,
  spendOf,
  spendText,
  withinDays,
  repoUrl,
  hookSettingsUrl,
  type Repository,
  type State,
} from "./data.ts";
import { Dialog, placeUnder } from "./ui.tsx";
import { toast } from "./feedback.tsx";
import {
  HostBadge,
  BulkCopy,
  RepoStatus,
  copiedSettings,
} from "./Repositories.tsx";

type Props = {
  repo: Repository;
  set: (change: Parameters<typeof saveRepo>[1]) => void;
  onBack: () => void;
};
type MenuProps = Omit<Props, "onBack"> & { onRemoved: () => void };

export function RepoHeader({ repo, set, onBack }: Props) {
  const s = useStats(repo);
  const { delivery } = useStore();
  return (
    <header className="rh">
      <button className="back" onClick={onBack}>
        <ArrowLeft /> Repositories
      </button>
      <div className="card rh-card">
        <div className="rh-row">
          <h1 className="repo-name rh-small">
            <HostBadge host={repo.host} />
            {repo.name}
          </h1>
          <RepoStatus repo={repo} />
          <span className="spacer" />
          <PauseButton repo={repo} set={set} />
          <MoreMenu repo={repo} set={set} onRemoved={onBack} />
        </div>
        <dl className="rh-stats">
          <div>
            <dt>Model</dt>
            <dd className="mono">{repo.model}</dd>
          </div>
          <div>
            <dt>Spend, 30 days</dt>
            <dd>{s.spend}</dd>
          </div>
          <div>
            <dt>Pull requests, 30 days</dt>
            <dd>{s.prs}</dd>
          </div>
          <div>
            <dt>Last review</dt>
            <dd>{s.last}</dd>
          </div>
          <div>
            <dt>{delivery.webhooks ? hookName(repo) : "Last check"}</dt>
            <dd
              className="rh-hook"
              data-status={repo.hook.status}
              data-hint={
                delivery.webhooks ? hookHint(repo) : checkHint(repo, delivery)
              }
            >
              <i />
              {delivery.webhooks ? hookLabel(repo) : checkLabel(repo)}
            </dd>
          </div>
        </dl>
        {repo.hook.status === "failing" &&
          (delivery.webhooks ? (
            <HookProblem repo={repo} />
          ) : (
            <CheckProblem repo={repo} />
          ))}
      </div>
    </header>
  );
}

const hookName = (repo: Repository) =>
  repo.host === "GitHub" ? "Webhook" : "Service hook";

function hookLabel(repo: Repository) {
  const { status, lastAt } = repo.hook;
  if (status === "ok") return lastAt ? ago(lastAt) : "Working";
  if (status === "failing")
    return lastAt ? `Failing, ${ago(lastAt)}` : "Failing";
  return "No deliveries yet";
}

function hookHint(repo: Repository) {
  const name = hookName(repo);
  const { status, lastAt, detail } = repo.hook;
  if (status === "ok")
    return `${name} working` + (lastAt ? `\nLast delivery ${ago(lastAt)}` : "");
  if (status === "failing")
    return `${name} failing\n${detail ?? "Deliveries are not arriving"}`;
  return `${name} installed\nNothing delivered yet. Send a test delivery to check it.`;
}

// Polling mode: the header shows when DiffBadger last checked the host.
function checkLabel(repo: Repository) {
  const { status, lastAt } = repo.hook;
  if (status === "failing")
    return lastAt ? `Failing, last worked ${ago(lastAt)}` : "Failing";
  return lastAt ? ago(lastAt) : "Not checked yet";
}

function checkHint(repo: Repository, delivery: State["delivery"]) {
  const every = `Checks ${repo.host} every ${seconds(delivery.pollSeconds)}`;
  const { status, lastAt, detail } = repo.hook;
  if (status === "failing")
    return `${every}\n${detail ?? `Could not reach ${repo.host}`}`;
  return every + (lastAt ? `\nLast check ${ago(lastAt)}` : "");
}

const seconds = (n: number) =>
  n % 60 === 0 ? (n === 60 ? "minute" : `${n / 60} minutes`) : `${n} seconds`;

async function checkNow(repo: Repository) {
  await toast.run(
    `Checking ${repo.host} for changes…`,
    `Checked ${repo.host}`,
    () => testHook(repo.id),
  );
}

// Shown in the header card while checks fail: what it means and the fix.
function CheckProblem({ repo }: { repo: Repository }) {
  return (
    <div className="rh-problem" role="alert">
      <TriangleAlert />
      <div className="grow">
        <strong>
          DiffBadger cannot reach {repo.host} for this repository.
        </strong>
        <span className="dim">
          {repo.hook.detail ?? "Checks are failing"}
          {repo.hook.lastAt ? `. Last good check ${ago(repo.hook.lastAt)}` : ""}
          . Reviews resume once it can check again.
        </span>
      </div>
      <button
        className="primary small-button"
        onClick={() => void checkNow(repo)}
      >
        <RefreshCw /> Check again
      </button>
    </div>
  );
}

// Ask the server to re-register the hook and have the host send a test
// delivery. The repository's hook status comes back updated.
async function testDelivery(repo: Repository, fix = false) {
  const name = hookName(repo);
  await toast.run(
    fix
      ? `Turning the ${name.toLowerCase()} back on…`
      : `Sending a test delivery…`,
    fix ? `${name} working again` : `Test delivery received`,
    () => testHook(repo.id),
  );
}

// Shown in the header card while deliveries fail: what it means and the fix.
function HookProblem({ repo }: { repo: Repository }) {
  return (
    <div className="rh-problem" role="alert">
      <TriangleAlert />
      <div className="grow">
        <strong>New pull requests are not reaching DiffBadger.</strong>
        <span className="dim">
          {repo.hook.detail ?? "Deliveries are failing"}
          {repo.hook.lastAt ? `, last attempt ${ago(repo.hook.lastAt)}` : ""}.
          Reviews resume once it is fixed.
        </span>
      </div>
      <a
        className="button ghost small-button"
        href={hookSettingsUrl(repo)}
        target="_blank"
        rel="noreferrer"
      >
        Open on {repo.host} <ExternalLink className="tiny" />
      </a>
      <button
        className="primary small-button"
        onClick={() => void testDelivery(repo, true)}
      >
        <Webhook /> Reconnect
      </button>
    </div>
  );
}

// Slim copy of the header that shows above the tabs once the card has scrolled
// out of view. It overlays the page instead of taking space, so nothing jumps.
export function RepoBar({ repo, set, onBack }: Props) {
  return (
    <div className="rh-bar">
      <button
        className="icon"
        aria-label="Back to repositories"
        data-hint="Back to repositories"
        onClick={onBack}
      >
        <ArrowLeft />
      </button>
      <strong className="repo-name">
        <HostBadge host={repo.host} />
        <span>{repo.name}</span>
      </strong>
      <RepoStatus repo={repo} />
      <span className="spacer" />
      <PauseButton repo={repo} set={set} />
    </div>
  );
}

function PauseButton({ repo, set }: Omit<Props, "onBack">) {
  return (
    <button
      className="ghost small-button"
      onClick={() => {
        set({ enabled: !repo.enabled });
        toast.done(repo.enabled ? "Reviews paused" : "Reviews resumed");
      }}
    >
      {repo.enabled ? <CirclePause /> : <CircleCheck />}
      {repo.enabled ? "Pause reviews" : "Resume reviews"}
    </button>
  );
}

function useStats(repo: Repository) {
  const { reviews } = useStore();
  const mine = reviews.filter((v) => v.repoId === repo.id);
  const month = withinDays(mine, 30);
  return {
    spend: spendText(spendOf(month)),
    prs: month.length,
    last: lastReviewText(mine[0], repo.addedAt).toLowerCase(),
  };
}

// Rarely used actions: open on the host, copy settings from another repo, remove.
function MoreMenu({ repo, set, onRemoved }: MenuProps) {
  const { repos, delivery } = useStore();
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState<"copy" | "remove" | null>(null);
  const others = repos.filter((r) => r.id !== repo.id);
  const close = () => menu.current?.hidePopover();
  return (
    <>
      <button
        ref={button}
        className="icon more-button"
        aria-label="More actions"
        popoverTarget={id}
      >
        <Ellipsis />
      </button>
      <div
        className="more-menu"
        popover="auto"
        id={id}
        ref={menu}
        onToggle={(e) => {
          if (e.currentTarget.matches(":popover-open"))
            placeUnder(menu.current, button.current);
        }}
      >
        <a
          href={repoUrl(repo)}
          target="_blank"
          rel="noreferrer"
          onClick={close}
        >
          <ExternalLink /> Open on {repo.host}
        </a>
        {delivery.webhooks ? (
          <button
            onClick={() => {
              close();
              void testDelivery(repo);
            }}
          >
            <Webhook /> Send a test delivery
          </button>
        ) : (
          <button
            onClick={() => {
              close();
              void checkNow(repo);
            }}
          >
            <RefreshCw /> Check for changes now
          </button>
        )}
        <button
          disabled={!others.length}
          onClick={() => {
            close();
            setDialog("copy");
          }}
        >
          <Copy /> Copy settings from…
        </button>
        <hr />
        <button
          className="bad-text"
          onClick={() => {
            close();
            setDialog("remove");
          }}
        >
          <Trash2 /> Remove repository
        </button>
      </div>
      {dialog === "copy" && (
        <BulkCopy
          count={1}
          sources={others}
          onClose={() => setDialog(null)}
          onApply={(source) => {
            setDialog(null);
            const change = copiedSettings(source, repo);
            void toast.run(
              `Copying settings from ${source.name}…`,
              change.settings
                ? `Copied settings from ${source.name}`
                : `Copied the reviewer from ${source.name}. The review settings stay with ${SETTINGS_FILE}.`,
              () => saveRepoNow(repo.id, change),
            );
          }}
        />
      )}
      {dialog === "remove" && (
        <Dialog
          title="Remove repository"
          onClose={() => setDialog(null)}
          footer={
            <>
              <button className="ghost" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button
                className="bad"
                onClick={() => {
                  setDialog(null);
                  void toast
                    .run(`Removing ${repo.name}…`, `Removed ${repo.name}`, () =>
                      removeRepo(repo.id),
                    )
                    .then((ok) => ok && onRemoved());
                }}
              >
                Remove
              </button>
            </>
          }
        >
          <p>
            Stop reviewing <strong>{repo.name}</strong>
            {delivery.webhooks
              ? `, remove DiffBadger's ${hookName(repo).toLowerCase()}`
              : ""}{" "}
            and delete its settings? Past usage stays in Analytics.
          </p>
        </Dialog>
      )}
    </>
  );
}
