// Portal state: a snapshot of the server, refreshed after every change and
// every 20 seconds while the tab is visible. Screens read it with useStore()
// and change it only through the actions below, which call the API.
import { useEffect, useState, useSyncExternalStore } from "react";
import type {
  AvailableRepo,
  OpenPr,
  PostedComments,
  Provider,
  ProviderKind,
  PullCheck,
  RemoteKind,
  RepoFile,
  Repository,
  Review as StoredReview,
  Settings,
  Snapshot,
  Suggestion,
} from "../shared/types.ts";

export * from "../shared/types.ts";
export {
  approxTokens,
  builtInPrompt,
  nestedContextFiles,
  resolveSources,
  STARTER_INSTRUCTIONS,
  type Files,
  type Source,
} from "../shared/prompt.ts";
export {
  decide,
  githubApprover,
  needsApproval,
  triggerSummary,
  type Decision,
  type PrFacts,
} from "../shared/triggers.ts";
export { parsePullLink } from "../shared/pullLink.ts";

// Reviews as the portal uses them: cost is always a number for sums, and
// costKnown says whether it means anything.
export type Review = Omit<StoredReview, "cost"> & {
  cost: number;
  costKnown: boolean;
};

export type State = Omit<Snapshot, "reviews"> & {
  reviews: Review[];
  loaded: boolean;
};

let state: State = {
  version: "",
  update: null,
  delivery: { webhooks: true, pollSeconds: 300 },
  prices: { at: null, models: {} },
  providers: [],
  connections: [],
  repos: [],
  reviews: [],
  events: [],
  loaded: false,
};
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function useStore(): State {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

// ---------- requests ----------

// The snapshot request keeps the browser's default cache mode: the server
// answers with an ETag, so an unchanged snapshot costs a 304, not a download.
async function api<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        "x-diffbadger": "1",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(
      "Could not reach DiffBadger. Check that the server is running.",
    );
  }
  const data = (await res.json().catch(() => null)) as {
    error?: string;
  } | null;
  if (
    res.status === 401 &&
    !path.startsWith("/api/login") &&
    !path.startsWith("/api/password")
  )
    setSession({ checked: true, setup: false, signedIn: false });
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);
  return data as T;
}

const view = (v: StoredReview): Review => ({
  ...v,
  cost: v.cost ?? 0,
  costKnown: v.cost !== null,
});

// Counts local changes. A snapshot requested before one of them is older
// than the screen and is fetched again instead of applied.
let localChanges = 0;

async function refresh() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = localChanges;
    const snap = await api<Snapshot>("GET", "/api/snapshot");
    if (started !== localChanges) continue;
    state = {
      ...snap,
      // A repository with a save still waiting keeps what is on screen.
      repos: snap.repos.map((r) =>
        pending.has(r.id) ? (state.repos.find((x) => x.id === r.id) ?? r) : r,
      ),
      reviews: snap.reviews.map(view),
      loaded: true,
    };
    emit();
    return;
  }
}

function patchState(change: Partial<State>) {
  localChanges++;
  state = { ...state, ...change };
  emit();
}

// ---------- session ----------

type Session = { checked: boolean; setup: boolean; signedIn: boolean };
let session: Session = { checked: false, setup: false, signedIn: false };
const sessionListeners = new Set<() => void>();
function setSession(next: Session) {
  session = next;
  sessionListeners.forEach((l) => l());
}
export function useSession(): Session {
  return useSyncExternalStore(
    (l) => {
      sessionListeners.add(l);
      return () => sessionListeners.delete(l);
    },
    () => session,
  );
}

export async function checkSession() {
  try {
    const s = await api<{ setup: boolean; signedIn: boolean }>(
      "GET",
      "/api/session",
    );
    setSession({ checked: true, ...s });
  } catch {
    setSession({ checked: true, setup: false, signedIn: false });
  }
}

export async function signIn(password: string) {
  await api("POST", "/api/login", { password });
  setSession({ checked: true, setup: false, signedIn: true });
}

export async function finishSetup(token: string, password: string) {
  await api("POST", "/api/setup", { token, password });
  setSession({ checked: true, setup: false, signedIn: true });
}

export async function signOut() {
  await api("POST", "/api/logout").catch(() => {});
  state = { ...state, loaded: false };
  setSession({ checked: true, setup: false, signedIn: false });
}

export const changePassword = (current: string, password: string) =>
  api("POST", "/api/password", { current, password });

// Keep the snapshot fresh while signed in and the tab is visible.
export function useLiveRefresh(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    void refresh().catch(() => {});
    const t = setInterval(() => {
      if (document.visibilityState === "visible")
        void refresh().catch(() => {});
    }, 20_000);
    const onVisible = () => {
      if (document.visibilityState === "visible")
        void refresh().catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled]);
}

// ---------- save indicator ----------

type SaveState = "idle" | "saving" | "saved" | "error";
let saveState: SaveState = "idle";
const saveListeners = new Set<() => void>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function setSave(next: SaveState) {
  saveState = next;
  saveListeners.forEach((l) => l());
  clearTimeout(saveTimer);
  if (next === "saved") saveTimer = setTimeout(() => setSave("idle"), 2200);
}
export function useSaveState(): SaveState {
  return useSyncExternalStore(
    (l) => {
      saveListeners.add(l);
      return () => saveListeners.delete(l);
    },
    () => saveState,
  );
}

// Errors from background saves, shown as toasts by the shell.
const errorListeners = new Set<(message: string) => void>();
export function onSaveError(listener: (message: string) => void) {
  errorListeners.add(listener);
  return () => errorListeners.delete(listener);
}

// ---------- repositories ----------

type RepoChange = Partial<
  Pick<
    Repository,
    | "options"
    | "enabled"
    | "providerId"
    | "model"
    | "instructionsPath"
    | "contextPaths"
    | "nestedContext"
    | "settings"
  >
>;

// Changes apply on screen at once and reach the server after a short pause,
// so typing in a number field sends one request, not one per key.
const pending = new Map<
  string,
  { change: RepoChange; timer: ReturnType<typeof setTimeout> }
>();

export function saveRepo(id: string, change: RepoChange, delay = 400) {
  patchState({
    repos: state.repos.map((r) =>
      r.id === id
        ? { ...r, ...change, options: { ...r.options, ...change.options } }
        : r,
    ),
  });
  setSave("saving");
  const queued = pending.get(id);
  if (queued) clearTimeout(queued.timer);
  const merged = { ...queued?.change, ...change };
  if (change.options)
    merged.options = { ...queued?.change.options, ...change.options };
  const timer = setTimeout(() => void flushRepo(id).catch(() => {}), delay);
  pending.set(id, { change: merged, timer });
}

// Save at once and wait for the server, for actions that report their own
// result. A failure rejects instead of raising the background save toast.
export async function saveRepoNow(id: string, change: RepoChange) {
  saveRepo(id, change);
  clearTimeout(pending.get(id)?.timer);
  await flushRepo(id, true);
}

async function flushRepo(id: string, quiet = false) {
  const queued = pending.get(id);
  if (!queued) return;
  pending.delete(id);
  try {
    const saved = await api<Repository>(
      "PATCH",
      `/api/repos/${id}`,
      queued.change,
    );
    // A screen already showing files read them from the paths saved before
    // this change, so read them again now when the paths changed.
    const paths = (
      ["instructionsPath", "contextPaths", "nestedContext"] as const
    ).some((k) => k in queued.change);
    forgetRepoFiles(id, paths);
    if (!pending.has(id))
      patchState({ repos: state.repos.map((r) => (r.id === id ? saved : r)) });
    setSave(pending.size ? "saving" : "saved");
  } catch (e) {
    setSave("error");
    if (!quiet)
      errorListeners.forEach((l) => l(`Not saved: ${(e as Error).message}`));
    void refresh().catch(() => {});
    throw e;
  }
}

// Change some review settings, merged onto the latest ones rather than the
// ones a screen last rendered, so two quick changes cannot undo each other.
export function saveSettings(id: string, change: Partial<Settings>) {
  const repo = state.repos.find((r) => r.id === id);
  if (repo) saveRepo(id, { settings: { ...repo.settings, ...change } });
}

// Read the repository's settings file again and show the settings it gives.
// With rereadFiles (Check again), its context and instructions files too.
export async function checkSettingsFile(id: string, rereadFiles = false) {
  const repo = await api<Repository>(
    "POST",
    `/api/repos/${id}/settings-file/check`,
  );
  if (rereadFiles) forgetRepoFiles(id, true);
  patchState({ repos: state.repos.map((r) => (r.id === id ? repo : r)) });
  return repo;
}

export const exportSettingsFile = (id: string) =>
  api<{ path: string; text: string }>(
    "GET",
    `/api/repos/${id}/settings-file/export`,
  );

export async function addRepo(body: {
  connectionId: string;
  externalId: string;
  providerId?: string;
  model?: string;
  copyFrom?: string;
  shadow?: boolean;
}) {
  const repo = await api<Repository>("POST", "/api/repos", body);
  await refresh();
  return repo;
}

export async function removeRepo(id: string) {
  await api("DELETE", `/api/repos/${id}`);
  patchState({ repos: state.repos.filter((r) => r.id !== id) });
}

export async function testHook(id: string) {
  const result = await api<{ ok: boolean; detail: string; repo: Repository }>(
    "POST",
    `/api/repos/${id}/hook/test`,
  );
  patchState({
    repos: state.repos.map((r) => (r.id === id ? result.repo : r)),
  });
  if (!result.ok) throw new Error(result.detail);
  return result.detail;
}

export const availableRepos = () =>
  api<{
    repos: AvailableRepo[];
    errors: { connectionId: string; error: string }[];
  }>("GET", "/api/available-repos");

// The ignored files and skipped bots each repository would start with, keyed
// "<connectionId>:<externalId>". One request for any number of repositories.
export type StartingSkips = {
  ignorePaths: string[];
  skipBots: boolean;
  bots: string[];
  // The repository keeps its settings in a settings file.
  settingsFile?: boolean;
};
export const startingSkips = (repos: AvailableRepo[]) =>
  api<Record<string, StartingSkips | { error: string }>>(
    "POST",
    "/api/available-repos/defaults",
    {
      repos: repos.map((r) => ({
        connectionId: r.connectionId,
        externalId: r.externalId,
      })),
    },
  );

// Context and instructions files on the default branch, cached per repository
// for a minute, and dropped when the repository is saved or checked again.
const FILES_MAX_AGE = 60_000;
const fileCache = new Map<
  string,
  { at: number; request: Promise<Record<string, RepoFile>> }
>();
let filesGeneration = 0;
const filesListeners = new Set<() => void>();
// Drop a repository's cached files. With reload, screens showing them read
// them again now; otherwise the next screen to open them does.
function forgetRepoFiles(repoId: string, reload = false) {
  for (const key of fileCache.keys())
    if (key.startsWith(repoId + ":")) fileCache.delete(key);
  if (!reload) return;
  filesGeneration++;
  filesListeners.forEach((l) => l());
}
function readRepoFiles(key: string, repoId: string) {
  const request = api<Record<string, RepoFile>>(
    "GET",
    `/api/repos/${repoId}/files`,
  );
  fileCache.set(key, { at: Date.now(), request });
  request.catch(() => {
    if (fileCache.get(key)?.request === request) fileCache.delete(key);
  });
  return request;
}
export function useRepoFiles(repo: Repository) {
  const generation = useSyncExternalStore(
    (l) => {
      filesListeners.add(l);
      return () => filesListeners.delete(l);
    },
    () => filesGeneration,
  );
  const key = `${repo.id}:${repo.instructionsPath}:${repo.contextPaths.join(",")}:${repo.nestedContext}`;
  const [files, setFiles] = useState<{
    key: string;
    files: Record<string, RepoFile> | null;
    error?: string;
  }>({
    key,
    files: null,
  });
  useEffect(() => {
    let live = true;
    const cached = fileCache.get(key);
    const request =
      cached && Date.now() - cached.at <= FILES_MAX_AGE
        ? cached.request
        : readRepoFiles(key, repo.id);
    request.then(
      (f) => live && setFiles({ key, files: f }),
      (e: Error) => live && setFiles({ key, files: {}, error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [key, repo.id, generation]);
  return files.key === key ? files : { key, files: null };
}

export const fetchRemote = (repo: Repository, kind: RemoteKind) =>
  api<Suggestion[]>("GET", `/api/repos/${repo.id}/suggestions/${kind}`);

export const openPullRequests = (repo: Repository) =>
  api<OpenPr[]>("GET", `/api/repos/${repo.id}/pulls`);

// What happened to a pull request and what DiffBadger would do with it now,
// by its link or by number in a repository. Reads only.
export const checkPull = (
  target: { url: string } | { repoId: string; pr: number },
) => api<PullCheck>("POST", "/api/pulls/check", target);

// Start a review and wait for it. Resolves with the review's ID.
// The comments a review posted, in host Markdown, or null for reviews from
// before DiffBadger kept them.
export async function postedComments(reviewId: string) {
  const { posted } = await api<{ posted: PostedComments | null }>(
    "GET",
    `/api/reviews/${encodeURIComponent(reviewId)}/posted`,
  );
  return posted;
}

export async function reviewNow(repo: Repository, pr: number) {
  const { jobId } = await api<{ jobId: string }>(
    "POST",
    `/api/repos/${repo.id}/reviews`,
    { pr, shadow: !!repo.options?.shadow },
  );
  await refresh().catch(() => {});
  for (let i = 0; i < 600; i++) {
    await new Promise((r) => setTimeout(r, i < 10 ? 500 : 1500));
    const job = await api<{
      status: string;
      reviewId: string | null;
      error: string | null;
    }>("GET", `/api/jobs/${jobId}`);
    if (job.status === "queued" || job.status === "running") continue;
    await refresh().catch(() => {});
    if (job.status === "failed")
      throw new Error(job.error ?? "The review failed");
    if (job.status === "cancelled") throw new Error("The review was cancelled");
    if (!job.reviewId)
      throw new Error(
        job.error ?? "Nothing to review: only ignored or binary files changed",
      );
    return job.reviewId;
  }
  throw new Error(
    "The review is taking long. It will show in Activity when done.",
  );
}

// ---------- providers and connections ----------

export async function addProvider(body: {
  kind: ProviderKind;
  label: string;
  key: string;
  baseUrl?: string;
}) {
  const p = await api<Provider>("POST", "/api/providers", body);
  await refresh();
  return p;
}

export async function testProvider(id: string) {
  const check = await api<NonNullable<Provider["check"]>>(
    "POST",
    `/api/providers/${id}/test`,
  );
  patchState({
    providers: state.providers.map((p) => (p.id === id ? { ...p, check } : p)),
  });
  // The test also refreshed this key's model list.
  await refresh();
  return check;
}

export async function replaceKey(id: string, key: string) {
  const p = await api<Provider>("PUT", `/api/providers/${id}/key`, { key });
  patchState({ providers: state.providers.map((x) => (x.id === id ? p : x)) });
  return p;
}

export async function removeProvider(id: string) {
  await api("DELETE", `/api/providers/${id}`);
  patchState({ providers: state.providers.filter((p) => p.id !== id) });
}

// How DiffBadger signs in to an Azure DevOps organization.
export type AzureCredentialInput =
  | { kind: "pat"; pat: string }
  | {
      kind: "servicePrincipal";
      tenantId: string;
      clientId: string;
      clientSecret: string;
      secretExpiresOn?: string | null; // YYYY-MM-DD
    };

export async function connectAzure(
  orgUrl: string,
  credential: AzureCredentialInput,
) {
  await api("POST", "/api/azure", { orgUrl, credential });
  await refresh();
}

// New PAT or service principal for an existing connection; repositories stay.
export async function replaceAzureCredential(
  connectionId: string,
  credential: AzureCredentialInput,
) {
  await api("PUT", `/api/azure/${connectionId}/credential`, { credential });
  await refresh();
}

export async function connectGitHubApp(body: {
  appId: string;
  slug: string;
  privateKey: string;
  webhookSecret: string;
}) {
  const out = await api<{ id: string; hookUrl: string | null }>(
    "POST",
    "/api/github/app",
    body,
  );
  await refresh();
  return out;
}

// Send the browser to GitHub with an app manifest. GitHub creates the app and
// returns to DiffBadger, which then opens the app's install page.
export async function createGitHubApp(options: {
  name?: string;
  organization?: string;
}) {
  const { action, manifest } = await api<{ action: string; manifest: string }>(
    "POST",
    "/api/github/manifest",
    options,
  );
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
}

export async function removeConnection(id: string) {
  await api("DELETE", `/api/connections/${id}`);
  patchState({ connections: state.connections.filter((c) => c.id !== id) });
}

// ---------- formatting and links ----------

// Reviews often cost a fraction of a cent; show that instead of "$0.00".
export const money = (v: number) =>
  v >= 100
    ? "$" + v.toLocaleString(undefined, { maximumFractionDigits: 0 })
    : v > 0 && v < 0.005
      ? "<$0.01"
      : "$" + v.toFixed(2);

// ---------- spend ----------

export const DAY = 86_400_000;

// What a set of reviews cost. Reviews without a known price are counted, never
// added as zero.
export type Spend = { cost: number; unpriced: number; reviews: number };
export function spendOf(reviews: Review[]): Spend {
  let cost = 0;
  let unpriced = 0;
  for (const v of reviews) {
    if (v.costKnown) cost += v.cost;
    else unpriced++;
  }
  return { cost, unpriced, reviews: reviews.length };
}

// What one API key spent: only the model calls it served. A review that fell
// back to another key splits between the two. Reviews from before calls were
// recorded count whole for the key they name; ones that name none are left out.
export function keySpend(
  reviews: Review[],
  providerId: string,
): Spend & { last?: Review } {
  let cost = 0;
  let unpriced = 0;
  let count = 0;
  let last: Review | undefined;
  for (const v of reviews) {
    const calls = v.usage?.length
      ? v.usage.filter((c) => (c.providerId ?? v.providerId) === providerId)
      : null;
    if (calls ? !calls.length : v.providerId !== providerId) continue;
    count++;
    if (!last || v.at > last.at) last = v;
    if (!calls) {
      if (v.costKnown) cost += v.cost;
      else unpriced++;
    } else if (calls.every((c) => typeof c.cost === "number"))
      cost += calls.reduce((sum, c) => sum + (c.cost as number), 0);
    else unpriced++;
  }
  return { cost, unpriced, reviews: count, last };
}

// Reviews from the last `days` days, or from `days` up to `until` days ago.
export function withinDays(
  reviews: Review[],
  days: number,
  until = 0,
  now = Date.now(),
) {
  return reviews.filter((v) => {
    const t = Date.parse(v.at);
    return t > now - days * DAY && t <= now - until * DAY;
  });
}

// "$1.20", "$1.20 + 2 unpriced", or "unknown" when no review has a price.
export function spendText(s: Spend) {
  if (s.unpriced && s.unpriced === s.reviews) return "unknown";
  return money(s.cost) + (s.unpriced ? ` + ${s.unpriced} unpriced` : "");
}

export const tokens = (v: number) =>
  v >= 1_000_000
    ? (v / 1_000_000).toFixed(1) + "M"
    : v >= 1_000
      ? (v / 1_000).toFixed(0) + "k"
      : String(v);

export function ago(iso: string) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago";
  return Math.round(s / 86400) + "d ago";
}

// The snapshot carries the last 90 days of reviews, so an older review
// cannot be shown and something added before then may not be "never".
export const REVIEW_DAYS = 90;
export function lastReviewText(review: Review | undefined, addedAt: string) {
  if (review) return ago(review.at);
  return Date.parse(addedAt) < Date.now() - REVIEW_DAYS * DAY
    ? `Not in ${REVIEW_DAYS} days`
    : "Never";
}

// Each path segment is encoded, so a "#" or "?" in a file name stays in the path.
export function fileUrl(repo: Repository, path: string, line?: number) {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  if (repo.host === "GitHub")
    return `${repo.url}/blob/${encodeURIComponent(repo.defaultBranch)}/${encoded}${line ? `#L${line}` : ""}`;
  return `${repo.url}?path=/${encoded}&version=GB${encodeURIComponent(repo.defaultBranch)}${line ? `&line=${line}&lineEnd=${line}&lineStartColumn=1&lineEndColumn=1` : ""}`;
}

export const repoUrl = (repo: Repository) => repo.url;

export function prUrl(repo: Repository, pr: number) {
  return repo.host === "GitHub"
    ? `${repo.url}/pull/${pr}`
    : `${repo.url}/pullrequest/${pr}`;
}

// Where the host shows this repository's webhook deliveries. In polling mode
// there are none, so the repository itself.
export function hookSettingsUrl(repo: Repository) {
  if (!state.delivery.webhooks) return repoUrl(repo);
  if (repo.host === "GitHub") {
    const app = state.connections.find((c) => c.id === repo.connectionId);
    return app?.url ?? repo.url;
  }
  return repo.url.split("/_git/")[0] + "/_settings/serviceHooks";
}

// ---------- cost estimates ----------

// What one review costs on a model, from this repository's average pull request
// size over the last 30 days (or every repository's, when it has none yet).
export function estimate(
  reviews: Review[],
  model: string,
  repoId?: string,
  prices: State["prices"] = state.prices,
): { perPr: number; perMonth: number; prs: number } | null {
  const price = priceOf(prices.models, model);
  if (!price) return null;
  const since = Date.now() - 30 * 86_400_000;
  const recent = reviews.filter(
    (v) => v.status === "done" && Date.parse(v.at) > since,
  );
  const mine = repoId ? recent.filter((v) => v.repoId === repoId) : [];
  const basis = mine.length ? mine : recent;
  const n = basis.length || 1;
  const input = basis.length
    ? basis.reduce((s, v) => s + v.inputTokens, 0) / n
    : 30_000;
  const output = basis.length
    ? basis.reduce((s, v) => s + v.outputTokens, 0) / n
    : 2_500;
  const perPr = costOf(price, input, output) ?? 0;
  const repos = new Set(recent.map((v) => v.repoId)).size || 1;
  const prs = mine.length || Math.round(recent.length / repos) || 20;
  return { perPr, perMonth: perPr * prs, prs };
}

// ---------- model choices ----------

// The cost shown at the end of a model dropdown, with the detail on hover.
export function modelCost(
  reviews: Review[],
  model: string,
  repoId?: string,
  prices: State["prices"] = state.prices,
): { text: string; hint: string } | null {
  if (!model) return null;
  const price = priceOf(prices.models, model);
  const c = price ? estimate(reviews, model, repoId, prices) : null;
  if (!price || !c)
    return {
      text: "No price known",
      hint:
        (prices.at
          ? "The price list has no price for this model, "
          : "Prices have not been pulled yet, ") +
        "so DiffBadger can't estimate its cost. Usage is still tracked in Analytics.",
    };
  const basis =
    repoId && reviews.some((v) => v.repoId === repoId)
      ? "this repository's"
      : "your average";
  return {
    text: `${money(c.perPr)}/PR · ${money(c.perMonth)}/mo`,
    hint: [
      `About ${money(c.perPr)} per pull request, about ${money(c.perMonth)} a month at ${c.prs} pull requests`,
      `Based on ${basis} pull request size over 30 days`,
      `$${price.input} per million input tokens, $${price.output} per million output`,
      ...(price.tiers?.length
        ? [
            `Higher rates past ${price.tiers[0].above.toLocaleString()} prompt tokens`,
          ]
        : []),
      ...(prices.at ? [`Prices updated ${ago(prices.at)}`] : []),
    ].join("\n"),
  };
}

// A key and model as one dropdown value. A key without a model list (an
// OpenAI-compatible endpoint) has one value for the key; its model ID is typed.
export type ModelTarget = { providerId: string; model: string };

export function modelValue(
  providers: Provider[],
  target: ModelTarget | null | undefined,
) {
  if (!target) return "";
  const provider = providers.find((p) => p.id === target.providerId);
  if (!provider) return "";
  return provider.models?.length
    ? `${target.providerId}\n${target.model}`
    : `${target.providerId}\n`;
}

export function modelTarget(value: string): ModelTarget {
  const at = value.indexOf("\n");
  return { providerId: value.slice(0, at), model: value.slice(at + 1) };
}

// One entry per key and model, labeled "Key · model", so a single choice
// sets both. `keep` stays listed even when the key's list no longer has it;
// `skip` is left out (the primary, in the fallback list); `listedOnly` drops
// keys whose model ID is typed.
export function modelOptions(
  providers: Provider[],
  reviews: Review[],
  repoId: string | undefined,
  opts: {
    keep?: ModelTarget | null;
    skip?: ModelTarget;
    listedOnly?: boolean;
  } = {},
) {
  const same = (a: ModelTarget | null | undefined, id: string, m: string) =>
    !!a && a.providerId === id && a.model === m;
  return providers.flatMap((p) => {
    const models = p.models ?? [];
    if (!models.length)
      return opts.listedOnly
        ? []
        : [
            {
              value: `${p.id}\n`,
              label: `${p.label} · type a model ID`,
              detail: p.kind + " · ••••" + p.keyTail,
            },
          ];
    const kept =
      opts.keep?.providerId === p.id &&
      opts.keep.model &&
      !models.includes(opts.keep.model)
        ? [opts.keep.model]
        : [];
    return [...kept, ...models]
      .filter((m) => !same(opts.skip, p.id, m))
      .map((m) => {
        const c = estimate(reviews, m, repoId);
        return {
          value: `${p.id}\n${m}`,
          label: `${p.label} · ${m}`,
          detail: c
            ? `About ${money(c.perPr)} per pull request`
            : "No price known",
        };
      });
  });
}

import { priceOf, costOf } from "../shared/types.ts";
