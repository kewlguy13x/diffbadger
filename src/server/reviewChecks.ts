import { isTestPath, source } from "./insights.ts";
import type { Batch } from "./review.ts";

// Only these fixed questions can reach the instructions or the response schema.
// File names and locations are untrusted data. A match is never a finding.
export const questions = {
  cleanup:
    "Trace the selector, connection and destructive operation together. Try an unrelated idle resource matching the naming pattern and a shared server selected in CI. What proves ownership and confines the target? Look for enforced guards beyond comments or an active-session check.",
  refresh:
    "Vary one effect dependency while the guard key stays equal. Can edits made against one source be saved to another? Also undo an edit by hand and refresh. Check resets, remounts and the actual read and write destinations.",
  binding:
    "Trace a reference shadowing an outer name. Compare for-of, for-in, classic for and switch case bindings. Check the fallback traversal. Show a concrete expression whose resolution or diagnostic changes.",
  ordering:
    "Trace each caller of the time comparison. Try a successful state change stamped earlier than the displayed value and two distinct writes with equal timestamps. Distinguish a late background response from an authoritative mutation. Check the clock contract and what the user sees.",
};

export type CheckKind = keyof typeof questions;
export type ReviewCheck = {
  kind: CheckKind;
  path: string;
  line: number;
  related: number[];
};

const script = /\.[cm]?[jt]sx?$/i;
const timeField =
  /\b(?:updated_?at|modified_?at|last_?modified|time_?stamp|saved_?at|changed_?at)\b/i;
const drop = /\bdrop\s+(?:database|schema|table)\b/i;
const dynamicTarget = /\$\{|\{\w*\}|%[is]|\+\s*\w|\|\|/i;
const comment = /^\s*(?:\/\/|\/\*|\*|#|--)/;

// Look only within a contiguous effect. The dependency list is useful even
// when the network calls on either side are outside the diff.
function refreshGuard(lines: Map<number, string>, line: number) {
  let start = line;
  while (start >= line - 24 && lines.has(start)) {
    const row = lines.get(start)!;
    if (!comment.test(row) && /\buse(?:Layout)?Effect\s*\(/.test(row)) break;
    if (/}\s*,\s*\[/.test(row)) return;
    start--;
  }
  if (start < line - 24 || !lines.has(start)) return;
  for (let end = line; end <= start + 32 && lines.has(end); end++) {
    const deps = lines.get(end)!.match(/}\s*,\s*\[([^\]]{1,512})\]\s*\)/);
    if (!deps) continue;
    const inputs = deps[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const guard = new Set(lines.get(line)!.match(/[\w$]+(?:\.[\w$]+)*/g));
    if (inputs.some((s) => guard.has(s)) && inputs.some((s) => !guard.has(s)))
      return [start, end];
    return;
  }
}

// Look only inside the declared body. Keep the same 16-line search window
// and stop at a gap in the patch, even if a closing brace is missing.
function orderingGate(
  lines: Map<number, string>,
  added: Map<number, string>,
  start: number,
  column: number,
) {
  const rows = [];
  for (let i = start; i <= start + 16 && lines.has(i); i++)
    rows.push(lines.get(i)!);
  const text = rows.join("\n").slice(column);
  const signature = text.startsWith("(")
    ? /^\((?:[^()]|\([^()]*\))*\)\s*(?::[^;{}]+)?(?=\{)/.exec(text)
    : /^=\s*(?:async\s+)?(?:\((?:[^()]|\([^()]*\))*\)|\w+)\s*(?::[^;={}]+)?=>\s*/.exec(
        text,
      );
  if (!signature) return;
  const body = text.slice(signature[0].length);
  const first = start + signature[0].split("\n").length - 1;
  const block = body.startsWith("{");
  let depth = 0;
  for (const [offset, row] of body.split("\n").entries()) {
    let end = row.length;
    for (const match of row.matchAll(/[{}();]/g)) {
      const token = match[0];
      if (token === "{" || token === "(") depth++;
      if (token === "}" || token === ")") depth--;
      if (depth < 0 || (depth === 0 && (block || token === ";"))) {
        end = match.index;
        break;
      }
    }
    const code = row.slice(0, end);
    const line = first + offset;
    if (added.has(line) && timeField.test(code) && /(?<!=)[<>]/.test(code))
      return line;
    if (end < row.length || (!block && depth === 0)) break;
  }
}

// Prefer the policy shared by the most callers. A local stale-response guard
// earlier in the diff should not crowd out a merge used by several actions.
function orderingSite(lines: Map<number, string>, added: Map<number, string>) {
  const calls = new Map<string, number[]>();
  const gates = new Map<number, { name: string; start: number }>();
  const codeLines = new Map<number, string>();
  for (const [line, code] of lines) {
    // Braces and apparent calls in quoted text are not part of the body.
    codeLines.set(
      line,
      comment.test(code)
        ? ""
        : code.replace(
            /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*$/g,
            " ",
          ),
    );
  }
  for (const [line, code] of codeLines) {
    const declaration =
      /\b(function|const|let|var)\s+(\w{1,128})\s*(?=[(=])/.exec(code);
    for (const [, callee] of code.matchAll(/\b(\w{1,128})\s*\(/g)) {
      if (declaration?.[1] === "function" && callee === declaration[2])
        continue;
      const sites = calls.get(callee) ?? [];
      if (sites.length < 6 && sites.at(-1) !== line) sites.push(line);
      calls.set(callee, sites);
    }
    if (declaration) {
      const gate = orderingGate(
        codeLines,
        added,
        line,
        declaration.index + declaration[0].length,
      );
      // The innermost declaration owns a comparison in a nested function.
      if (gate) gates.set(gate, { name: declaration[2], start: line });
    }
  }
  let best: { line: number; related: number[] } | undefined;
  for (const [line, { name, start }] of gates) {
    const sites = calls.get(name);
    if (sites && (!best || sites.length + 1 > best.related.length))
      best = { line, related: [start, ...sites] };
  }
  return best;
}

function references(
  lines: Map<number, string>,
  pattern: RegExp,
  anchor: number,
) {
  const related: number[] = [];
  for (const [at, row] of lines) {
    if (at !== anchor && !comment.test(row) && pattern.test(row))
      related.push(at);
    if (related.length >= 6) break;
  }
  return related;
}

// Reserve space for each kind even if one large file has many matches.
// Only added lines in the current masked batch can trigger a check.
export function reviewChecks(batch: Batch) {
  const checks: ReviewCheck[] = [];
  for (const [path, added] of batch.added) {
    if (
      isTestPath(path) ||
      !(source.test(path) || /\.(sql|sh|ps1)$/i.test(path))
    )
      continue;
    const visible = batch.visible.get(path)!;
    // Bound whole-file lookups even if a patch repeats a trigger on every line.
    const scanned = new Set<CheckKind>();
    function first(kind: CheckKind) {
      if (
        scanned.has(kind) ||
        checks.filter((c) => c.kind === kind).length >= 3
      )
        return false;
      scanned.add(kind);
      return true;
    }
    for (const [line, code] of added) {
      if (comment.test(code)) continue;
      const operation = drop.exec(code);
      if (
        operation &&
        dynamicTarget.test(code.slice(operation.index)) &&
        first("cleanup")
      ) {
        const related = references(
          visible,
          /\b(?:pg_database|information_schema|datname|process\.env|getenv)\b/i,
          line,
        );
        checks.push({ kind: "cleanup", path, line, related });
      }
      if (
        timeField.test(code) &&
        /(?<!=)[<>]/.test(code) &&
        first("ordering")
      ) {
        const site = orderingSite(visible, added);
        if (site) checks.push({ kind: "ordering", path, ...site });
      }
      if (!script.test(path)) continue;
      if (
        /\.current\b/.test(code) &&
        /===/.test(code) &&
        /\breturn\b/.test(code)
      ) {
        const related = refreshGuard(visible, line);
        if (related && first("refresh"))
          checks.push({ kind: "refresh", path, line, related });
      }
      if (/\b(?:is)?For(?:Of|In)Statement\b/.test(code) && first("binding")) {
        const bindings =
          /\b(?:isVariableDeclarationList|isVariableStatement|isBindingElement|declarations)\b/;
        const related = references(visible, bindings, line);
        if (related.length || bindings.test(code))
          checks.push({ kind: "binding", path, line, related });
      }
    }
  }
  return checks;
}
