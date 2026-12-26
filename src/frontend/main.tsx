// DiffBadger portal shell:
// a sticky rail with grouped nav and a usage card, a top bar with the sidebar
// toggle, a command palette search on Ctrl/Cmd+K and the theme switch.
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  House,
  FolderGit2,
  KeyRound,
  ChartNoAxesColumn,
  LogOut,
  UserRound,
  LockKeyhole,
  PanelLeft,
  Search,
  Coins,
  Menu,
  X,
  ChevronRight,
  ExternalLink,
  CornerDownLeft,
  GitPullRequest,
  type LucideIcon,
} from "lucide-react";
import { Home } from "./Home.tsx";
import { Repositories } from "./Repositories.tsx";
import { Providers } from "./Providers.tsx";
import { Analytics } from "./Analytics.tsx";
import {
  useStore,
  useSession,
  useLiveRefresh,
  checkSession,
  onSaveError,
  signOut,
  changePassword,
  spendOf,
  spendText,
  withinDays,
  parsePullLink,
  type Repository,
} from "./data.ts";
import { SignIn } from "./SignIn.tsx";
import { Dialog, Field, placeUnder } from "./ui.tsx";
import { Toasts, ThemeButton, ChangePill, toast } from "./feedback.tsx";
import { HoverHint } from "./tooltip.tsx";
import { step } from "./controls.tsx";
import { TitleDetail, useDocumentTitle } from "./title.ts";
import { PullCheckDialog } from "./PullCheck.tsx";
import { runReview } from "./Activity.tsx";
import "./style.css";

const PAGES = [
  { name: "Home", icon: House, page: Home },
  { name: "Analytics", icon: ChartNoAxesColumn, page: Analytics },
  { name: "Repositories", icon: FolderGit2, page: Repositories },
  { name: "Providers", icon: KeyRound, page: Providers },
] as const;

// Section label shown above the first page of each group.
const SECTION: Record<string, string> = {
  Home: "Overview",
  Repositories: "Setup",
};

// The hash is "#Page" or "#Page/detail"; only the first part picks the page.
function current() {
  const name = decodeURIComponent(location.hash.slice(1)).split("/")[0];
  return PAGES.find((p) => p.name === name) ?? PAGES[0];
}

function preference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function savePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Keep the preference for this page only when storage is blocked.
  }
}

function App() {
  const [page, setPage] = useState(current);
  const [compact, setCompact] = useState(
    preference("diffbadger-compact") === "true",
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const { version, update } = useStore();
  useEffect(() => {
    const on = () => {
      setPage(current());
      setMenuOpen(false);
    };
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  // What the open page names inside itself (a repository and its tab), kept
  // only for the page that set it.
  const [detail, setDetail] = useState<{ page: string; text: string } | null>(
    null,
  );
  const setTitleDetail = useCallback(
    (text: string | null) =>
      setDetail(text === null ? null : { page: current().name, text }),
    [],
  );
  useDocumentTitle(detail?.page === page.name ? detail.text : page.name);
  const Page = page.page;
  return (
    <div className={compact ? "drive compact" : "drive"}>
      <div className="d-rail">
        <div className="rail-head">
          <a className="brand" href="#Home">
            <img src="/favicon-192.png" alt="" className="library-mark" />
            <span>DiffBadger</span>
          </a>
          <button
            className="icon mobile-menu"
            aria-expanded={menuOpen}
            aria-controls="drive-menu"
            aria-label="Navigation"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {menuOpen ? <X /> : <Menu />}
          </button>
        </div>
        <div
          id="drive-menu"
          className={menuOpen ? "d-nav opened" : "d-nav"}
          role="navigation"
          aria-label="Portal"
        >
          {PAGES.map((p) => (
            <React.Fragment key={p.name}>
              {SECTION[p.name] && <small>{SECTION[p.name]}</small>}
              <a
                aria-label={p.name}
                data-hint={compact ? p.name : undefined}
                href={"#" + p.name}
                aria-current={page.name === p.name ? "page" : undefined}
              >
                <p.icon />
                <span>{p.name}</span>
              </a>
            </React.Fragment>
          ))}
        </div>
        <SpendCard active={page.name === "Analytics"} />
        {version && (
          <small className="rail-version">
            Version {version}
            {update && (
              <a href={update.url} target="_blank" rel="noreferrer">
                Update to {update.version} <ExternalLink className="tiny" />
              </a>
            )}
          </small>
        )}
      </div>
      <div className="d-body">
        <div className="row d-top">
          <button
            className="icon d-collapse"
            data-hint={compact ? "Expand sidebar" : "Collapse sidebar"}
            aria-label="Toggle sidebar"
            aria-expanded={!compact}
            onClick={() => {
              setCompact(!compact);
              savePreference("diffbadger-compact", String(!compact));
            }}
          >
            <PanelLeft />
          </button>
          <PortalSearch />
          <span className="spacer" />
          <AccountMenu />
          <ThemeButton />
        </div>
        <main>
          {/* key remounts the page so each page's first-load skeleton runs on navigation */}
          <TitleDetail.Provider value={setTitleDetail}>
            <Page key={page.name} />
          </TitleDetail.Provider>
        </main>
      </div>
      <Toasts />
      <HoverHint />
    </div>
  );
}

// Bottom-of-rail card: spend this month
// against the last 30 days, with the change over the 30 days before.
function SpendCard({ active }: { active: boolean }) {
  const { reviews } = useStore();
  const spend = spendOf(withinDays(reviews, 30));
  const prior = spendOf(withinDays(reviews, 60, 30)).cost;
  const change = prior ? (spend.cost - prior) / prior : null;
  const start = new Date();
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  const mtd = spendOf(
    reviews.filter((v) => Date.parse(v.at) >= start.getTime()),
  );
  return (
    <a
      className="d-storage"
      href="#Analytics"
      aria-label="Spend"
      data-hint={[
        "Review spend",
        spendText(mtd) + " this month",
        spendText(spend) + " in the last 30 days",
        change === null
          ? ""
          : (change >= 0 ? "Up " : "Down ") +
            Math.abs(Math.round(change * 100)) +
            "% on the 30 days before",
      ]
        .filter(Boolean)
        .join("\n")}
      aria-current={active ? "page" : undefined}
    >
      <Coins />
      <strong>Spend</strong>
      <span className="spacer" />
      <ChangePill change={change} />
      <progress value={mtd.cost} max={spend.cost || 1} />
      <small>
        {spendText(mtd)} this month of {spendText(spend)} in 30 days
      </small>
    </a>
  );
}

type Hit = {
  title: string;
  detail: string;
  href: string;
  icon: LucideIcon;
  group: string;
  // Done instead of following href.
  run?: () => void;
};

function lastReview(repo: Repository, at: Map<string, number>) {
  return at.get(repo.id) ?? Date.parse(repo.addedAt);
}

// Search: a top bar button that opens a modal palette.
// With no query it lists recently reviewed repositories and every page. A
// pasted pull request link offers the pull request check first.
function PortalSearch() {
  const { repos, reviews } = useStore();
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, set] = useState(false);
  const [text, change] = useState("");
  // The link being checked in the pull request check dialog.
  const [checking, setChecking] = useState<string | null>(null);
  const [index, move] = useState(0);
  const q = text.trim().toLowerCase();
  function show() {
    change("");
    move(0);
    set(true);
    ref.current?.showModal();
    input.current?.focus();
  }
  useEffect(() => {
    function toggle() {
      if (ref.current?.open) ref.current.close();
      // Leave other open dialogs (add repository, add key) alone.
      else if (!document.querySelector("dialog[open]")) show();
    }
    function shortcut(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (!e.repeat) toggle();
      }
    }
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, []);
  const latest = new Map<string, number>();
  for (const v of reviews) {
    const t = Date.parse(v.at);
    if (t > (latest.get(v.repoId) ?? 0)) latest.set(v.repoId, t);
  }
  const repoHits: Hit[] = repos
    .filter((r) => r.name.toLowerCase().includes(q))
    .sort((a, b) => lastReview(b, latest) - lastReview(a, latest))
    .slice(0, q ? 10 : 5)
    .map((r) => ({
      title: r.name,
      detail: r.host + " · " + r.model + (r.enabled ? "" : " · paused"),
      href: "#Repositories/" + r.id,
      icon: FolderGit2,
      group: q ? "Repositories" : "Recently reviewed",
    }));
  const routes: Hit[] = PAGES.filter((p) =>
    p.name.toLowerCase().includes(q),
  ).map((p) => ({
    title: p.name,
    detail: "",
    href: "#" + p.name,
    icon: p.icon,
    group: "Pages",
  }));
  const link = parsePullLink(text, repos);
  const checkHits: Hit[] = link
    ? [
        {
          title: `Check pull request #${link.pr} in ${link.added ? link.repo.name : link.name}`,
          detail: link.added
            ? "What happened to it and what DiffBadger would do now"
            : "Not added to DiffBadger",
          href: "check:" + text.trim(),
          icon: GitPullRequest,
          group: "Pull request",
          run: () => setChecking(text.trim()),
        },
      ]
    : [];
  // A link matches no repository or page by name, so they are left out.
  const hits = link ? checkHits : [...repoHits, ...routes];
  function go(hit: Hit) {
    ref.current?.close();
    if (hit.run) hit.run();
    else location.hash = hit.href.slice(1);
  }
  useEffect(() => {
    if (open)
      document
        .getElementById("hit-" + index)
        ?.scrollIntoView({ block: "nearest" });
  }, [index, open]);
  const mac = /Mac/.test(navigator.platform);
  return (
    <>
      <button
        className="palette-button"
        aria-keyshortcuts="Control+k Meta+k"
        aria-label="Search portal"
        onClick={show}
      >
        <Search />
        <span>Search, or paste a pull request link</span>
        <kbd>{mac ? "⌘ K" : "Ctrl K"}</kbd>
      </button>
      <dialog
        ref={ref}
        className="palette"
        aria-label="Search portal"
        onClose={() => set(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) ref.current?.close();
        }}
      >
        <div className="palette-top">
          <Search />
          <input
            ref={input}
            role="combobox"
            aria-label="Search, or paste a pull request link"
            autoComplete="off"
            aria-expanded={open}
            aria-controls="hits"
            aria-activedescendant={hits[index] ? "hit-" + index : undefined}
            placeholder="Search, or paste a pull request link"
            value={text}
            onChange={(e) => {
              change(e.target.value);
              move(0);
            }}
            onKeyDown={(e) => {
              const next = step(e.key, index, hits.length);
              if (next !== undefined) {
                e.preventDefault();
                move(next);
              }
              if (e.key === "Enter" && hits[index]) {
                e.preventDefault();
                go(hits[index]);
              }
            }}
          />
          <button onClick={() => ref.current?.close()}>Esc</button>
        </div>
        <div role="listbox" aria-label="Search results" id="hits">
          {hits.map((hit, i) => (
            <React.Fragment key={hit.href}>
              {hits[i - 1]?.group !== hit.group && (
                <div className="hit-group">{hit.group}</div>
              )}
              <div
                role="option"
                id={"hit-" + i}
                aria-selected={i === index}
                data-active={i === index}
                onMouseDown={(e) => e.preventDefault()}
                onPointerMove={() => move(i)}
                onClick={() => go(hit)}
              >
                <hit.icon />
                <span>
                  {hit.title}
                  {hit.detail && <small>{hit.detail}</small>}
                </span>
                {index === i ? <CornerDownLeft /> : <ChevronRight />}
              </div>
            </React.Fragment>
          ))}
          {!hits.length && <p role="status">No results found</p>}
        </div>
        <footer>
          <kbd>↑</kbd>
          <kbd>↓</kbd> Navigate <kbd>Enter</kbd> Open
        </footer>
      </dialog>
      {checking && (
        <PullCheckDialog
          url={checking}
          onClose={() => setChecking(null)}
          onReview={(repo, pr) => void runReview(repo, pr)}
        />
      )}
    </>
  );
}

// Signed out: the sign-in or first-run screen. Signed in: the portal.
function Root() {
  const session = useSession();
  useEffect(() => {
    void checkSession();
    const off = onSaveError((message) => toast.fail(message));
    return () => void off();
  }, []);
  useLiveRefresh(session.signedIn);
  if (!session.checked) return null;
  if (!session.signedIn) return <SignIn setup={session.setup} />;
  return <App />;
}

createRoot(document.getElementById("root")!).render(<Root />);

// Account actions: change the admin password, sign out.
function AccountMenu() {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [changing, setChanging] = useState(false);
  return (
    <>
      <button
        ref={button}
        className="icon"
        aria-label="Account"
        data-hint="Account"
        popoverTarget={id}
      >
        <UserRound />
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
        <button
          onClick={() => {
            menu.current?.hidePopover();
            setChanging(true);
          }}
        >
          <LockKeyhole /> Change password
        </button>
        <button
          onClick={() => {
            menu.current?.hidePopover();
            void signOut();
          }}
        >
          <LogOut /> Sign out
        </button>
      </div>
      {changing && <ChangePassword onClose={() => setChanging(false)} />}
    </>
  );
}

function ChangePassword({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState("");
  const valid = current.length > 0 && next.length >= 10;
  const save = async () => {
    try {
      await changePassword(current, next);
      onClose();
      toast.done("Password changed. Sign in again.");
      await signOut();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Dialog
      title="Change password"
      onClose={onClose}
      footer={
        <>
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={!valid}
            onClick={() => void save()}
          >
            Change password
          </button>
        </>
      }
    >
      <Field label="Current password">
        <input
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
      </Field>
      <Field
        label="New password"
        hint="At least 10 characters. Every session signs out."
      >
        <input
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
      </Field>
      {error && <p className="form-error">{error}</p>}
    </Dialog>
  );
}
