import type { Finding, Insights, Settings } from "../shared/types.ts";
import type { ChangedFile } from "./hosts/types.ts";
export const source =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|rb|php|swift|kt|cpp|h|c)$/i;
import { ignoreMatcher, type Batch } from "./review.ts";

export function isTestPath(path: string) {
  // Keep camel-case test suffixes distinct from words like "latest".
  return (
    /(^|\/)(__tests__|tests?|specs?)\/|(^|\/)test_|(^|[\/._-])(tests?|spec)\./i.test(
      path,
    ) || /Tests?\.[^./]+$/.test(path)
  );
}
// A secret-looking name, also inside a longer one such as AWS_SECRET_ACCESS_KEY
// or DB_PASSWORD, and the = or : after it. The prefix is bounded, so a long
// line like a-a-a-... cannot make the match quadratic.
const secretName =
  "(?<![a-z0-9])(?:[a-z0-9]{1,24}[_-]){0,4}(?:password|passwd|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret(?:[_-]?access)?(?:[_-]?key)?)(?![a-z0-9])" +
  "[\"']?\\s*[:=]\\s*";
const namedSecret = new RegExp(secretName, "gi");
// A name with a quoted value, or a known token shape.
const quotedCredential = new RegExp(
  secretName +
    "[\"'][^\\s\"'$]{8,}[\"']" +
    "|\\b(?:gh[pousr]_|sk-|sk_live_|rk_live_|github_pat_|AKIA)[\\w-]{16,}" +
    "|\\bxox[abpr]-[\\w-]{10,}" +
    "|\\bAIza[\\w-]{30,}" +
    "|-----BEGIN [A-Z ]*PRIVATE KEY-----",
  "i",
);

// A name with an unquoted value that ends the line (.env, YAML) and contains
// a digit, so `secret: someVariable` stays readable. A run of value characters
// is read once however many names it holds: a single expression would read it
// again for each one, and a long crafted line could then stall the server.
function unquotedCredential(line: string) {
  let end = 0;
  let lastDigit = -1;
  let endsLine = false;
  for (const match of line.matchAll(namedSecret)) {
    const start = match.index + match[0].length;
    if (start >= end) {
      const run = /[a-z0-9_\-+/=~]*/iy;
      run.lastIndex = start;
      const value = run.exec(line)![0];
      end = start + value.length;
      for (lastDigit = end - 1; lastDigit >= start; lastDigit--)
        if (/\d/.test(line[lastDigit])) break;
      const rest = /\s*(?:#|$)/y;
      rest.lastIndex = end;
      endsLine = rest.test(line);
    }
    if (endsLine && end - start >= 8 && lastDigit >= start) return true;
  }
  return false;
}

// In source code an unquoted value is an expression or a name
// (`secret = secret_v2`), so only quoted values and known token shapes count.
// path, when known, selects the rules for that kind of file.
const hasCredential = (line: string, path?: string) =>
  quotedCredential.test(line) ||
  (!(path && source.test(path)) && unquotedCredential(line));
const checks: [RegExp, string][] = [
  [
    /\b(?:drop\s+(?:table|column|database|schema)|truncate\s+(?:table\s+)?\w+|delete\s+from\s+\w+\s*;)/i,
    "Destructive database operation",
  ],
  [
    /\b(?:authorize|allowAnonymous|requireAuth|hasPermission|permissions?|roles?|isAdmin)\b/i,
    "Access control changed",
  ],
  [
    /\b(?:(?:it|test|describe)\.(?:skip|todo|only)|xit|xdescribe|pytest\.mark\.skip|Disabled|Ignore)\b/,
    "Tests may be disabled or restricted",
  ],
  [
    /\b(?:rm\s+-\w*[rf]|rmtree|unlinkSync|rmSync|Remove-Item|RemoveAll)\b/i,
    "File deletion",
  ],
];
// What a line inside a PEM block can hold: base64 (or base64url), blank, or
// a header such as `Proc-Type: 4,ENCRYPTED`. Anything else ends the block.
const keyBody = /^(?:[a-z0-9+/=_-]*|[a-z-]+:\s.*)$/i;
export function mask(text: string, path?: string) {
  let privateKey = false;
  return text.replace(/^.*$/gm, (line) => {
    // A hunk header keeps its line numbers; only the function context git may
    // print after it is masked. It does not end a key block: the same key can
    // continue in the next hunk with no BEGIN line of its own.
    const hunk = line.match(/^@@ [^@]* @@/);
    if (hunk)
      return hasCredential(line.slice(hunk[0].length), path)
        ? hunk[0] + " [credential redacted]"
        : line;
    const body = line.replace(/^[+ -]/, "");
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(line)) privateKey = true;
    else if (
      privateKey &&
      !/-----END [A-Z ]*PRIVATE KEY-----/i.test(line) &&
      !keyBody.test(body)
    )
      // A block a hunk cut short: this line is code, not key material.
      privateKey = false;
    if (!privateKey && !hasCredential(line, path)) return line;
    if (/-----END [A-Z ]*PRIVATE KEY-----/i.test(line)) privateKey = false;
    return (line.match(/^[+ -]/)?.[0] ?? "") + "[credential redacted]";
  });
}

// Follow simple React state keys through the post-change hunk lines. Keep
// locations only. A partial diff cannot prove the absence of other guards.
function reuseRisk(lines: string[]) {
  const hooks = new Map<string, string>();
  type Site = { line: number; added: boolean };
  const writes = new Map<string, Map<string, Site>>();
  const comparisons: { left: string; right: string; site: Site }[] = [];
  let line = 0;
  for (const row of lines) {
    if (row.startsWith("@@")) {
      line = Number(row.match(/^@@ -\d+(?:,\d+)? \+(\d+)/)?.[1] ?? 0);
      continue;
    }
    if (!line || (row[0] !== "+" && row[0] !== " ")) continue;
    const site = { line: line++, added: row[0] === "+" };
    const code = row.slice(1).split("//", 1)[0].trim();
    if (!code || /^(?:\/\*|\*)/.test(code)) continue;
    const hook = code.match(
      /\bconst\s+\[\s*(\w{1,128})\s*,\s*(\w{1,128})\s*\]\s*=\s*(?:React\.)?useState\b/,
    );
    if (hook && hooks.size < 32) {
      hooks.set(hook[1], hook[2]);
      writes.set(hook[2], new Map());
    }
    if (!hooks.size) continue;
    for (const [, setter, value] of code.matchAll(
      /(?<![.\w$])(\w{1,128})\s*\(\s*(\w{1,128})\s*\)/g,
    )) {
      const calls = writes.get(setter);
      // A reset on a single exceptional path cannot cover every edit.
      if (
        (value === "null" || value === "undefined") &&
        /\b(?:if|catch)\b|\&\&|\?/.test(code)
      )
        continue;
      if (calls && (site.added || !calls.has(value))) calls.set(value, site);
    }
    for (const [, left, right] of code.matchAll(
      /(?<![.\w$])(\w{1,128})\s*===\s*(\w{1,128})(?![.\w$(])/g,
    )) {
      if (hooks.has(left) || hooks.has(right))
        comparisons.push({ left, right, site });
    }
  }
  for (const { left, right, site } of comparisons) {
    // The live input may itself be backed by a hook.
    for (const [stored, live] of [
      [left, right],
      [right, left],
    ]) {
      const setter = hooks.get(stored);
      if (
        !setter ||
        stored === live ||
        /^(?:true|false|null|undefined|\d+)$/.test(live)
      )
        continue;
      const calls = writes.get(setter)!;
      const write = calls.get(live);
      if (
        write &&
        (site.added || write.added) &&
        !calls.has("null") &&
        !calls.has("undefined")
      )
        return { write: write.line, comparison: site.line };
    }
  }
}

export function inspect(files: ChangedFile[], settings: Settings): Insights {
  const ignored = ignoreMatcher(settings.ignorePaths);
  const signals: Insights["signals"] = [];
  const credentials: Insights["signals"] = [];
  const transitions: Insights["signals"] = [];
  let code = false,
    tested = false;
  for (const { path, previousPath, patch = "", additions, status } of files) {
    if (ignored(path) || (previousPath && ignored(previousPath))) continue;
    const flag = (reason: string) => {
      if (signals.length < 30) signals.push({ path, reason });
    };
    if (source.test(path) && isTestPath(path))
      tested ||= additions > 0 && status !== "removed";
    else if (source.test(path) && additions) code = true;
    if (
      /(^|\/)(package\.json|requirements[^/]*\.txt|go\.mod|Cargo\.toml|pom\.xml|pyproject\.toml|Gemfile|[^/]+\.csproj)$/i.test(
        path,
      )
    )
      flag("Dependency manifest changed");
    if (
      /(^|\/)(\.github\/workflows\/|azure-pipelines|\.gitlab-ci|Jenkinsfile)/i.test(
        path,
      )
    )
      flag("Build or deployment pipeline changed");
    if (/(\.tf$|(^|\/)(Dockerfile|compose\.|k8s\/|helm\/))/i.test(path))
      flag("Infrastructure changed");
    if (/(auth|permissions?|access[-_]?control)/i.test(path))
      flag("Access control file changed");
    const lines = patch.split("\n");
    const added = lines.filter((l) => l.startsWith("+"));
    if (
      transitions.length < 30 &&
      /\.[cm]?[jt]sx?$/.test(path) &&
      !isTestPath(path) &&
      patch.includes("useState")
    ) {
      const stateReuse = reuseRisk(lines);
      if (stateReuse)
        transitions.push({
          path,
          stateReuse,
          reason: `Stored state written at line ${stateReuse.write} can match again at line ${stateReuse.comparison}. No reset is visible in the diff. After success for A, edit to B and revert to A before B completes. Check whether an old result can enable an action while the refresh is pending or after it fails.`,
        });
    }
    if (credentials.length < 30 && added.some((l) => hasCredential(l, path)))
      credentials.push({
        path,
        reason: "Possible credential added. Verify and rotate if exposed",
      });
    for (const [pattern, reason] of checks) {
      const candidates =
        reason === "Access control changed"
          ? lines.filter((l) => /^[+-]/.test(l))
          : added;
      if (candidates.some((l) => pattern.test(l))) flag(reason);
    }
  }
  return {
    signals: [...credentials, ...transitions, ...signals].slice(0, 30),
    testGap: code && !tested,
  };
}

// Require independent agreement and an exact, single-line anchor at the PR head.
export async function validateFixes(
  findings: Finding[],
  plan: Batch,
  read: (path: string) => Promise<string | undefined>,
) {
  const files = new Map<string, string[]>();
  for (const f of findings) {
    if (!f.applicable) continue;
    delete f.applicable;
    if (
      f.posted !== "inline" ||
      !f.fix?.trim() ||
      // Tabs are fine; other control characters, newlines and backticks are not.
      /[\x00-\x08\x0a-\x1f\x60]/.test(f.fix) ||
      hasCredential(f.fix, f.path) ||
      f.fix.length >= 4000
    )
      continue;
    const expected = plan.added.get(f.path)?.get(f.line);
    if (
      !expected?.trim() ||
      expected.includes("[credential redacted]") ||
      expected.trim() === f.fix.trim()
    )
      continue;
    if (!files.has(f.path)) {
      if (files.size >= 8) continue;
      const text = await read(f.path).catch(() => undefined);
      files.set(f.path, text?.split(/\r?\n/) ?? []);
    }
    if (files.get(f.path)?.[f.line - 1] === expected) f.applicable = true;
  }
}
