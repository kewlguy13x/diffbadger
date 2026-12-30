// The contract every code host adapter implements. The review service only talks
// to GitHub and Azure DevOps through this interface, so tests can swap in fakes.
import type { Host, RepoFile } from "../../shared/types.ts";

// Where a repository lives on its host. externalId is the host's stable ID
// (GitHub numeric repository ID, Azure DevOps repository GUID).
export type RepoRef = {
  beforeComment?: () => void;
  connectionId: string;
  externalId: string;
  name: string; // owner/repo, or org/project/repo
  defaultBranch: string;
  // Host-specific routing kept from discovery, e.g. GitHub installation ID or
  // Azure DevOps project. Adapters own its contents.
  extra: Record<string, string>;
};

export type PullFacts = {
  number: number;
  title: string;
  body: string;
  author: string; // login (GitHub) or unique name (Azure DevOps)
  authorIsBot: boolean;
  draft: boolean;
  state: "open" | "closed";
  labels: string[];
  targetBranch: string; // without refs/heads/
  sourceBranch: string;
  headSha: string;
  baseSha: string; // target branch tip the diff is against
  url: string; // web page of the pull request
};

export type ChangedFile = {
  path: string;
  previousPath?: string; // set for renames
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  // Unified diff hunks starting at the first "@@" line, without file headers.
  // Missing for binary files and for files the host would not diff.
  patch?: string;
  binary?: boolean;
};

export type Changes = {
  files: ChangedFile[];
  // True when these are only the changes after sinceSha. False when the full
  // pull request diff was returned, either because no sinceSha was given or
  // because sinceSha is no longer in the branch history (a force push).
  incremental: boolean;
  forcePushed: boolean; // sinceSha was given but is not an ancestor of the head
  // True when the host capped the file list (GitHub stops at 3000 files), so
  // files past the cap are missing and the review cannot be complete.
  truncated?: boolean;
};

export type ListChangesOptions = {
  // Paths whose contents need not be read, such as ignored files. Hosts that
  // build patches from file contents (Azure DevOps) still list these files,
  // without a patch and with zero line counts.
  skip?: (path: string) => boolean;
};

// File paths at a commit. truncated is set when the host returned only part
// of a very large tree (GitHub cuts a recursive tree at about 100,000 entries).
export type PathList = string[] & { truncated?: true };

// One comment to post on a changed line, on the new (right) side of the diff.
export type InlineComment = {
  key: string; // stable per finding, so a re-review does not post it twice
  path: string;
  line: number;
  body: string; // Markdown
};

// What is already on the pull request from earlier reviews. The service stores
// it and passes it back so the adapter edits instead of duplicating.
export type PublishState = {
  summaryCommentId?: string;
  summaryThreadId?: string; // Azure DevOps keeps comments in threads
  inlineThreads?: Record<string, string>; // host root comment or thread ID to finding ID
  inlineKeys: string[]; // InlineComment.key values already posted
};

export type PublishResult = PublishState & {
  // Inline comments the host rejected (for example a line outside the diff).
  // The service moves these into the summary on the next edit.
  rejected: string[];
};

export type ThreadKind = "inline" | "conversation";

// A pull request comment found by polling.
export type PolledComment = {
  threadId?: string;
  threadKind?: ThreadKind;
  id: string; // stable per comment on its host
  pr: number;
  actor: string; // login (GitHub) or unique name (Azure DevOps)
  actorIsBot: boolean;
  body: string;
  createdAt: string; // ISO time
};

export type HookStatus = {
  status: "ok" | "failing" | "unknown";
  lastAt?: string; // ISO time of the last delivery or attempt
  detail?: string;
};

export interface HostClient {
  readonly host: Host;
  // Repositories this connection can see, for the Add repository picker.
  listRepos(): Promise<RepoRef[]>;
  listOpenPulls(repo: RepoRef): Promise<PullFacts[]>;
  getPull(repo: RepoRef, number: number): Promise<PullFacts>;
  // GitHub records who applied a label. Missing history cannot grant approval.
  labelActor?(
    repo: RepoRef,
    number: number,
    label: string,
  ): Promise<string | undefined>;
  linkedItems(repo: RepoRef, pull: PullFacts): Promise<string[]>;
  // The changed files with patches, paginating internally. GitHub lists at
  // most 3000 files and then sets truncated. With sinceSha, only files the
  // pull request itself changes are kept, so target branch changes merged in
  // by "Update branch" are left out.
  listChanges(
    repo: RepoRef,
    pull: PullFacts,
    sinceSha?: string,
    options?: ListChangesOptions,
  ): Promise<Changes>;
  // A file at a branch name or commit SHA, or null when it does not exist.
  // withUpdatedAt also looks up when the file last changed, which costs an
  // extra call on GitHub; only the portal's file view needs it.
  readFile(
    repo: RepoRef,
    ref: string,
    path: string,
    options?: { withUpdatedAt?: boolean },
  ): Promise<RepoFile | null>;
  // Every file path at ref whose base name is one of names ("AGENTS.md").
  findFiles(repo: RepoRef, ref: string, names: string[]): Promise<PathList>;
  // Every file path at ref, sorted.
  listFiles(repo: RepoRef, ref: string): Promise<PathList>;
  // Suggestions for the settings screens.
  listBranches(repo: RepoRef): Promise<string[]>;
  listLabels(
    repo: RepoRef,
  ): Promise<{ name: string; color?: string; description?: string }[]>;
  // Authors of recent pull requests (last 30 days), with bot flags and counts.
  recentAuthors(
    repo: RepoRef,
  ): Promise<{ name: string; bot: boolean; prs: number }[]>;
  // Top-level and second-level folders with file counts at the default branch.
  listFolders(repo: RepoRef): Promise<{ path: string; files: number }[]>;
  // Recover host thread IDs for inline findings published before they were stored.
  findingThreads(repo: RepoRef, pr: number): Promise<Record<string, string>>;
  // Azure service hooks identify a reply's thread without its file context.
  threadKind?(
    repo: RepoRef,
    pr: number,
    id: string,
  ): Promise<ThreadKind | null>;
  // Create or edit the one summary comment, then add inline comments not posted yet.
  publish(
    repo: RepoRef,
    pull: PullFacts,
    review: { summary: string; inline: InlineComment[] },
    prior: PublishState,
  ): Promise<PublishResult>;
  // Reply on the pull request, used to acknowledge comment commands.
  reply(repo: RepoRef, pull: PullFacts, body: string): Promise<void>;
  // Whether this user may use comment commands, which spend money. GitHub
  // asks for write access. Azure DevOps cannot check Git permissions with a
  // PAT, so any project member except a service identity may use them.
  hasWriteAccess(repo: RepoRef, user: string): Promise<boolean>;
  // Conversation comments on the given pull requests created at or after
  // since (ISO time), oldest first, for polling mode where no webhooks arrive.
  // Include inline replies for feedback only. Exclude system messages. The caller
  // de-duplicates by id, so returning a comment twice is harmless. truncated
  // means more comments exist after the last one read; resumeAt is then the
  // creation time of that last comment, wanted or not, to continue from.
  listComments(
    repo: RepoRef,
    since: string,
    prs: number[],
  ): Promise<{
    comments: PolledComment[];
    truncated: boolean;
    resumeAt?: string;
  }>;
  // Make sure the host sends events for this repository to callbackUrl.
  // GitHub Apps get events app-wide, so this is a no-op there.
  ensureHook(repo: RepoRef, callbackUrl: string, secret: string): Promise<void>;
  // Remove anything ensureHook created for this install.
  removeHook(repo: RepoRef): Promise<void>;
  hookStatus(repo: RepoRef): Promise<HookStatus>;
  // Ask the host to send a test delivery now.
  testHook(repo: RepoRef): Promise<{ ok: boolean; detail: string }>;
}

// A host webhook reduced to what the service acts on. Events the service
// ignores (edits, unlabels, drafts) are not parsed at all. deliveryId is the
// host's ID for the delivery; a redelivery of the same event keeps it.
export type HostEvent = { deliveryId?: string } & (
  | { kind: "ping"; connectionId: string }
  | {
      kind: "pull";
      connectionId: string;
      repoExternalId: string;
      pr: number;
      action:
        | "opened"
        | "reopened"
        | "pushed" // new commits
        | "ready" // draft marked ready for review
        | "labeled"
        | "closed";
      actor: string;
      after?: string; // the new head, when the host says
      label?: string;
    }
  | {
      kind: "comment";
      threadId?: string;
      threadKind?: ThreadKind;
      createdAt?: string;
      feedbackOnly?: boolean;
      connectionId: string;
      repoExternalId: string;
      pr: number;
      actor: string;
      actorIsBot: boolean;
      body: string;
    }
);

// Bot-owned summary comments carry this marker so they can be found again.
export const SUMMARY_MARKER = "<!-- diffbadger:summary -->";
