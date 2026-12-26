import { createHash } from "node:crypto";
import type { Finding, Progress } from "../shared/types.ts";
import type { ChangedFile } from "./hosts/types.ts";
import type { Batch } from "./review.ts";
import { mask } from "./insights.ts";

type Issue = {
  id: string;
  path: string;
  line: number;
  title: string;
  anchor: string;
  occurrence: number;
  copies: number;
  status: "open" | "fixed" | "dismissed";
};
export type Memory = {
  issues: Issue[];
  dependencies: [string, string[]][];
  incomplete: boolean;
};

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 16);
const anchor = (code: string) => digest(code.trim());

// An incremental push can change code a previous finding relied on. Re-read
// the original PR patch for affected files, not just the tip-to-tip delta.
export function affectedFiles(previous: Memory, delta: ChangedFile[]) {
  const changed = new Set(delta.flatMap((f) => [f.path, f.previousPath]));
  const paths = new Set<string>();
  for (const issue of previous.issues)
    if (changed.has(issue.path)) paths.add(issue.path);
  for (const [path, deps] of previous.dependencies)
    if (deps.some((p) => changed.has(p))) paths.add(path);
  return paths;
}

// New-side line number to text for each added line of a unified diff patch.
function addedLines(patch: string) {
  const added = new Map<number, string>();
  let next = 0;
  for (const row of patch.split("\n")) {
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) next = Number(hunk[1]);
    else if (!next || !row || row.startsWith("\\")) continue;
    else if (row[0] === "+") added.set(next++, row.slice(1));
    else if (row[0] === " ") next++;
  }
  return added;
}

// Lines of each anchor, in source order.
function byAnchor(added: Map<number, string>) {
  const lines = new Map<string, number[]>();
  for (const [line, code] of added) {
    const hash = anchor(code);
    const same = lines.get(hash);
    if (same) same.push(line);
    else lines.set(hash, [line]);
  }
  return lines;
}

// prFiles are the pull request's whole changes. When given, identical lines
// are counted across the whole pull request, so a finding in a file this
// incremental review saw only partly gets the ID a full review would give it.
export function reconcile(
  previous: Memory,
  candidates: Finding[],
  plan: Batch,
  files: ChangedFile[],
  partial: boolean,
  prFiles?: ChangedFile[],
) {
  const issues = previous.issues.map((issue) => ({ ...issue }));
  const progress: Progress[] = [];
  const matched = new Set<string>();
  const findings: Finding[] = [];
  const renames = new Map(
    files.filter((f) => f.previousPath).map((f) => [f.previousPath!, f.path]),
  );
  for (const item of issues) item.path = renames.get(item.path) ?? item.path;
  const current = new Map<string, Map<string, number[]>>();
  for (const [path, added] of plan.added) current.set(path, byAnchor(added));
  for (const f of prFiles ?? []) {
    const seen = plan.added.get(f.path);
    if (!seen || !f.patch) continue;
    const whole = addedLines(mask(f.patch, f.path));
    // Use the whole patch only if it agrees with every line reviewed here.
    if (
      [...seen].every(([line, code]) => whole.get(line)?.trim() === code.trim())
    )
      current.set(f.path, byAnchor(whole));
  }

  const located = candidates.flatMap((f) => {
    const code = plan.added.get(f.path)?.get(f.line);
    if (code === undefined) return [];
    const hash = anchor(code);
    const lines = current.get(f.path)!.get(hash)!;
    return [
      { f, hash, occurrence: lines.indexOf(f.line), copies: lines.length },
    ];
  });
  // Match equal source in source order even after a block moves. If an
  // identical line is inserted or removed, do not guess which was dismissed.
  const fits = (c: (typeof located)[number], i: Issue) =>
    !matched.has(i.id) &&
    i.path === c.f.path &&
    i.anchor === c.hash &&
    i.occurrence === c.occurrence &&
    i.copies === c.copies;
  // Exact titles claim their issue first, so a reworded finding processed
  // earlier cannot take another finding's ID.
  const priors = new Map<(typeof located)[number], Issue>();
  for (const c of located) {
    const prior = issues.find((i) => fits(c, i) && i.title === c.f.title);
    if (!prior) continue;
    priors.set(c, prior);
    matched.add(prior.id);
  }
  for (const c of located) {
    if (priors.has(c)) continue;
    const matches = issues.filter((i) => fits(c, i));
    if (matches.length !== 1) continue;
    priors.set(c, matches[0]);
    matched.add(matches[0].id);
  }

  for (const c of located) {
    const { f, hash, occurrence, copies } = c;
    const prior = priors.get(c);
    const id =
      prior?.id ??
      digest(JSON.stringify([f.path, hash, occurrence, copies, f.title]));
    matched.add(id);
    if (prior?.status === "dismissed") {
      prior.line = f.line;
      continue;
    }
    const state = prior
      ? prior.status === "fixed"
        ? "reopened"
        : "existing"
      : "new";
    const next: Issue = {
      id,
      path: f.path,
      line: f.line,
      title: f.title,
      anchor: hash,
      occurrence,
      copies,
      status: "open",
    };
    if (prior) Object.assign(prior, next);
    else issues.push(next);
    findings.push({ ...f, id, state });
  }
  for (const i of issues) {
    if (matched.has(i.id) && i.status === "open") continue;
    if (i.status === "fixed") continue;
    // Silence by the model is insufficient. Require the supporting source
    // to have disappeared from a fully rechecked file as well.
    if (
      !partial &&
      current.has(i.path) &&
      !current.get(i.path)!.has(i.anchor)
    ) {
      i.status = "fixed";
    }
    progress.push({
      id: i.id,
      title: i.title,
      path: i.path,
      line: i.line,
      state: i.status === "open" ? "carried" : i.status,
    });
  }
  return { issues, findings, progress };
}
