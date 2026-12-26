// Pieces both host adapters use the same way.
import { SUMMARY_MARKER, type ChangedFile } from "./types.ts";

// A failed host call. status is the HTTP status, 429 for rate limits, or 0
// when the host was unreachable. Messages never include tokens or response bodies.
export class HostError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HostError";
    this.status = status;
  }
}

export const RECENT_AUTHOR_DAYS = 30;

// A header value from Node's incoming headers, looked up without regard to case.
export function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const wanted = name.toLowerCase();
  let value = headers[wanted];
  if (value === undefined) {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === wanted);
    value = key === undefined ? undefined : headers[key];
  }
  return Array.isArray(value) ? value[0] : value;
}

// Top-level and second-level folders with the number of files under each.
export function countFolders(
  paths: string[],
): { path: string; files: number }[] {
  const counts = new Map<string, number>();
  for (const file of paths) {
    const parts = file.split("/");
    if (parts.length > 1) counts.set(parts[0], (counts.get(parts[0]) ?? 0) + 1);
    if (parts.length > 2) {
      const second = `${parts[0]}/${parts[1]}`;
      counts.set(second, (counts.get(second) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([path, files]) => ({ path, files }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// Pull request counts per author over the last RECENT_AUTHOR_DAYS, most first.
export function countRecentAuthors(
  pulls: { name: string; bot: boolean; createdAt: string }[],
): { name: string; bot: boolean; prs: number }[] {
  const since = Date.now() - RECENT_AUTHOR_DAYS * 24 * 60 * 60_000;
  const authors = new Map<
    string,
    { name: string; bot: boolean; prs: number }
  >();
  for (const pull of pulls) {
    if (!pull.name || !(Date.parse(pull.createdAt) >= since)) continue;
    const entry = authors.get(pull.name) ?? {
      name: pull.name,
      bot: pull.bot,
      prs: 0,
    };
    entry.prs += 1;
    authors.set(entry.name, entry);
  }
  return [...authors.values()].sort(
    (a, b) => b.prs - a.prs || a.name.localeCompare(b.name),
  );
}

// The summary body with the marker that lets DiffBadger find it again.
export function withSummaryMarker(summary: string): string {
  return summary.includes(SUMMARY_MARKER)
    ? summary
    : `${summary}\n\n${SUMMARY_MARKER}`;
}

// The text of each line a patch adds.
function addedLines(file: ChangedFile) {
  return (file.patch ?? "")
    .split("\n")
    .filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1));
}

// Merging the target branch into a pull request ("Update branch") puts the
// target's changes into the diff since the last review. Files only the target
// changed are dropped. A file both changed keeps its incremental patch only
// when every line it adds is one the pull request adds (`whole`, the pull
// request's own diff); otherwise the pull request's own patch is used for it.
export function ownLines(
  incremental: ChangedFile[],
  whole: ChangedFile[],
): ChangedFile[] {
  const own = new Map(whole.map((f) => [f.path, f]));
  return incremental.flatMap((f) => {
    const mine = own.get(f.path);
    if (!mine) return [];
    const added = new Set(addedLines(mine));
    return addedLines(f).every((line) => added.has(line)) ? [f] : [mine];
  });
}
