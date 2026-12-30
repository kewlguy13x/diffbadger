// Small, read-only samples from the target revision. Never follow arbitrary
// model requests or promote source text to the instructions channel.
import { posix } from "node:path";
import type { ChangedFile, HostClient, RepoRef } from "./hosts/types.ts";
import { ignoreMatcher, type Batch } from "./review.ts";
import type { ReviewCheck } from "./reviewChecks.ts";

import { mask, source } from "./insights.ts";
const sensitive =
  /(^|\/)(?:\.|[^/]*(?:secret|credential|private[-_]?key|password))|[\\\x00-\x1f]/i;
const stem = (p: string) =>
  posix
    .basename(p)
    .replace(source, "")
    .replace(/\.(test|spec)$/, "");
const nearby = (a: string, b: string) => posix.dirname(a) === posix.dirname(b);

// Find a handler close to a changed line without scanning every possible pair.
function nearbyHandler(
  lines: string[],
  added: Map<number, string>,
  marker: RegExp,
) {
  let best = -1;
  let distance = 41;
  for (const [i, line] of lines.entries()) {
    if (!marker.test(line)) continue;
    for (let offset = 0; offset < distance; offset++) {
      if (added.has(i + 1 - offset) || added.has(i + 1 + offset)) {
        best = i;
        distance = offset;
        break;
      }
    }
  }
  return best;
}

function importsIn(path: string, code: string) {
  const imports = new Set(
    Array.from(
      code.matchAll(
        /(?:from\s*|import\s*|require\(\s*)["'](\.{1,2}\/[^"'\n]+)["']/g,
      ),
      (m) => posix.join(posix.dirname(path), m[1]).replace(source, ""),
    ),
  );
  return imports;
}

// Invalidate either side of an import when both files belong to the PR.
// These paths never need a target-branch fetch.
export function changedDependencies(
  plan: Batch,
  dependencies: Map<string, string[]>,
) {
  const edges: [string, string][] = [];
  const modules = new Map<string, string>();
  for (const path of plan.reviewed)
    if (source.test(path))
      modules.set(path.replace(source, "").replace(/\/index$/, ""), path);
  function link(a: string, b: string) {
    const list = dependencies.get(a) ?? [];
    if (!list.includes(b) && list.length < 32) list.push(b);
    dependencies.set(a, list);
  }
  for (const [path, added] of plan.added) {
    if (!source.test(path)) continue;
    const fresh = importsIn(path, [...added.values()].join("\n"));
    const existing = importsIn(path, plan.context.get(path)!.join("\n"));
    for (const name of new Set([...fresh, ...existing])) {
      const other = modules.get(name);
      if (other && path !== other) {
        if (fresh.has(name) && edges.length < 12) edges.push([path, other]);
        link(path, other);
        link(other, path);
      }
    }
  }
  return edges;
}

export function evidenceReader(
  client: Pick<HostClient, "readFile" | "listFiles">,
  ref: RepoRef,
  base: string,
  ignorePaths: string[],
  changed: Set<string>,
  head?: {
    sha: string;
    files: () => Promise<ChangedFile[] | undefined>;
  },
) {
  const ignore = ignoreMatcher(ignorePaths);
  let blocked: Set<string> | undefined;
  let paths: string[] | undefined;
  const cache = new Map<string, string>();
  return async (
    batch: Batch,
    comparisons = new Map<string, Set<string>>(),
    checks: ReviewCheck[] = [],
  ) => {
    const dependencies = new Map<string, string[]>();
    const excerpts: string[] = [];
    let unavailable = false;
    const targets = batch.reviewed.filter(
      (p) => source.test(p) && !sensitive.test(p),
    );
    if (!targets.length || !base)
      return { excerpts, dependencies, unavailable };
    try {
      paths ??= (await client.listFiles(ref, base)).filter(
        (p) =>
          source.test(p) &&
          !sensitive.test(p) &&
          !ignore(p) &&
          !changed.has(p) &&
          !p.startsWith("/") &&
          posix.normalize(p) === p,
      );
    } catch {
      return { excerpts, dependencies, unavailable: true };
    }
    async function linesFor(path: string, revision = base) {
      const key = revision + ":" + path;
      if (!cache.has(key)) {
        if (cache.size >= 12) return [];
        cache.set(key, "");
        try {
          const content = (await client.readFile(ref, revision, path))?.content;
          if (content && !content.includes("\0"))
            cache.set(key, mask(content.slice(0, 64000), path));
        } catch {
          unavailable = true;
        }
      }
      return cache.get(key)?.split("\n") ?? [];
    }
    function excerpt(lines: string[], start: number) {
      return lines
        .slice(start, start + 12)
        .map((l, i) => start + i + 1 + " | " + l)
        .join("\n")
        .slice(0, 1200);
    }
    let handlerLimit = 2;
    const guards = checks.filter(
      ({ kind, path }) =>
        kind === "refresh" &&
        targets.includes(path) &&
        batch.context.get(path)?.length,
    );
    // Companion paths come from target instructions. Guards refer only to
    // changed files. Both use the same exclusions and read limits at PR head.
    if (head?.sha && (comparisons.size || guards.length)) {
      // A rename can predate the latest push. Without a complete listing,
      // a companion's old name cannot be checked against the exclusions.
      if (!blocked) {
        const files = await head.files().catch(() => undefined);
        if (!files) return { excerpts, dependencies, unavailable: true };
        blocked = new Set(
          files
            .filter(
              ({ previousPath }) =>
                previousPath &&
                (ignore(previousPath) || sensitive.test(previousPath)),
            )
            .map(({ path }) => path),
        );
      }
      const excluded = blocked;
      const allowed = (path: string) =>
        source.test(path) &&
        !sensitive.test(path) &&
        !excluded.has(path) &&
        !ignore(path) &&
        !posix.isAbsolute(path) &&
        posix.normalize(path) === path;
      for (const [other, owners] of comparisons) {
        if (excerpts.length >= 4) break;
        if (!allowed(other)) continue;
        const lines = await linesFor(other, head.sha);
        if (!lines[0] && lines.length <= 1) continue;
        const tokens = new Set<string>();
        for (const path of owners) {
          const deps = dependencies.get(path) ?? [];
          deps.push(other);
          dependencies.set(path, deps);
          for (const line of batch.added.get(path)!.values())
            for (const word of line.match(/[a-zA-Z_]\w{4,}/g) ?? [])
              tokens.add(word);
        }
        let best = 0,
          score = 0;
        for (const [i, line] of lines.entries()) {
          const hits = (line.match(/\w+/g) ?? []).filter((w) =>
            tokens.has(w),
          ).length;
          if (hits > score) {
            best = i;
            score = hits;
          }
        }
        excerpts.push(
          JSON.stringify({
            revision: "PR head",
            path: other,
            text: excerpt(lines, Math.max(0, best - 4)),
          }),
        );
      }
      handlerLimit = excerpts.length + 2;
      // The guard line is numbered at the PR head. Even the old side of an
      // incremental patch may be a different revision from the target branch.
      for (const { path, line } of guards) {
        if (excerpts.length >= handlerLimit) break;
        if (!allowed(path)) continue;
        const lines = await linesFor(path, head.sha);
        if (line > lines.length) continue;
        for (const step of [-1, 1]) {
          if (excerpts.length >= handlerLimit) break;
          for (let distance = 1; distance <= 64; distance++) {
            const i = line - 1 + step * distance;
            if (
              !/\b(?:fetch|request|axios(?:\.(?:get|put|post|patch))?)\s*\(/.test(
                lines[i] ?? "",
              )
            )
              continue;
            excerpts.push(
              JSON.stringify({
                revision: "PR head",
                path,
                text: excerpt(lines, Math.max(0, i - 2)),
              }),
            );
            break;
          }
        }
      }
    }
    // Reserve reads for direct dependencies across the whole batch before
    // spending the file budget on possible callers near the first file.
    const searches = targets.slice(0, 8).map((path) => {
      const code = [
        ...batch.context.get(path)!,
        ...batch.added.get(path)!.values(),
      ].join("\n");
      const imports = importsIn(path, code);
      const names = new Set(
        Array.from(
          code.matchAll(
            /\b(?:function|class|const|def|func|interface|type)\s+(\w{3,})/g,
          ),
          (m) => m[1],
        ),
      );
      if (stem(path).length >= 3) names.add(stem(path));
      const tracksState = /\b(?:useState|useReducer|useEffect|setState)\b/.test(
        code,
      );
      return { path, imports, names, tracksState };
    });
    // The success assignment may be in the diff while the reset and failure
    // handlers are not. Base line numbers are approximate after edits.
    for (const { path, tracksState } of searches) {
      if (
        !tracksState ||
        !batch.context.get(path)!.length ||
        excerpts.length >= handlerLimit
      )
        continue;
      const lines = await linesFor(path);
      const added = batch.added.get(path)!;
      for (const marker of [/\bcatch\s*[({]/, /\buseEffect\s*\(/]) {
        const best = nearbyHandler(lines, added, marker);
        if (best >= 0)
          excerpts.push(
            JSON.stringify({
              path,
              text: excerpt(lines, Math.max(0, best - 2)),
            }),
          );
        if (excerpts.length >= handlerLimit) break;
      }
    }
    const direct = new Set(searches.flatMap(({ imports }) => [...imports]));
    for (const { path, imports, names } of searches) {
      const candidates = paths
        .map((p) => {
          const module = p.replace(source, "").replace(/\/index$/, "");
          const imported = imports.has(module);
          const test = stem(p).replace(/^test_|_test$/g, "") === stem(path);
          return {
            p,
            imported,
            rank: imported
              ? 0
              : direct.has(module)
                ? 1
                : test
                  ? 2
                  : nearby(path, p)
                    ? 3
                    : 4,
          };
        })
        .sort((a, b) => a.rank - b.rank);
      const deps: string[] = [];
      // Reserve slots synchronously, then consume results in rank order.
      for (let start = 0; start < Math.min(12, candidates.length); start += 3) {
        if (deps.length >= 4 || excerpts.length >= 8) break;
        const group = candidates.slice(start, start + 3);
        const samples = await Promise.all(group.map(({ p }) => linesFor(p)));
        for (const [indexInGroup, { p, imported }] of group.entries()) {
          if (deps.length >= 4 || excerpts.length >= 8) break;
          const lines = samples[indexInGroup];
          const mentions = (l: string) =>
            l.match(/\w+/g)?.some((word) => names.has(word));
          // Show the use of a changed symbol rather than just its import.
          let index = lines.findIndex(
            (l) => !/^\s*(import|from)\b/.test(l) && mentions(l),
          );
          if (index < 0) index = lines.findIndex(mentions);
          if (index < 0 && imported)
            index = lines.findIndex((l) =>
              /\b(export|class|function|def|interface)\b/.test(l),
            );
          if (index < 0 && !imported) continue;
          const start = Math.max(0, index - 4);
          const text = excerpt(lines, start);
          if (!lines.length || (lines.length === 1 && !lines[0])) continue;
          deps.push(p);
          excerpts.push(JSON.stringify({ for: path, path: p, text }));
        }
      }
      dependencies.set(path, [
        ...new Set([...(dependencies.get(path) ?? []), ...deps]),
      ]);
    }
    return { excerpts, dependencies, unavailable };
  };
}
