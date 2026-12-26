// Pull request links, read the same way by the server (server/pullCheck.ts)
// and the portal's search palette.
import type { Host } from "./types.ts";

// A link reduced to what is compared: the host and the percent-decoded path
// segments. Scheme, query and hash are dropped. The legacy Azure DevOps form
// https://<org>.visualstudio.com/[DefaultCollection/]... becomes
// dev.azure.com/<org>/..., so either form matches a repository added with
// the other.
type Located = { host: string; raw: string[]; segments: string[] };

function decode(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function locate(text: string): Located | null {
  const trimmed = text.trim();
  let url: URL;
  try {
    url = new URL(
      /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
    );
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  let host = url.host.toLowerCase();
  let raw = url.pathname.split("/").filter(Boolean).map(decode);
  const legacy = host.match(/^([^.]+)\.visualstudio\.com$/);
  if (legacy) {
    host = "dev.azure.com";
    if (raw[0]?.toLowerCase() === "defaultcollection") raw = raw.slice(1);
    raw = [legacy[1], ...raw];
  }
  return { host, raw, segments: raw.map((s) => s.toLowerCase()) };
}

const isNumber = (s: string | undefined) => !!s && /^[1-9]\d{0,9}$/.test(s);

const MARKER: Record<Host, string> = {
  GitHub: "pull",
  "Azure DevOps": "pullrequest",
};

// Where a link names a pull request: .../<owner>/<repo>/pull/<n> or
// .../_git/<repo>/pullrequest/<n>. -1 when it names none.
function markerAt(at: Located) {
  const s = at.segments;
  return s.findIndex(
    (seg, i) =>
      isNumber(s[i + 1]) &&
      ((seg === MARKER.GitHub && i >= 2) ||
        (seg === MARKER["Azure DevOps"] && s[i - 2] === "_git")),
  );
}

// The repository a link names, as DiffBadger names repositories
// (owner/repo, or org/project/repo).
function nameIn(at: Located, marker: number) {
  if (at.segments[marker] === MARKER.GitHub)
    return at.raw.slice(marker - 2, marker).join("/");
  return [...at.raw.slice(0, marker - 2), at.raw[marker - 1]].join("/");
}

export type PullLink<R> =
  | { added: true; repo: R; pr: number }
  // A pull request link for a repository that is not added.
  | { added: false; name: string; pr: number };

// The added repository and pull request number a pasted link points at, or
// null when the text is not a pull request link. A link matches a repository
// when it starts with the repository's own link, compared without case, then
// has the host's pull request segment and a number. Anything after the
// number (/files, /commits) is ignored.
export function parsePullLink<R extends { host: Host; url: string }>(
  text: string,
  repos: R[],
): PullLink<R> | null {
  const at = locate(text);
  const marker = at ? markerAt(at) : -1;
  if (!at || marker < 0) return null;
  for (const repo of repos) {
    const home = locate(repo.url);
    if (!home || home.host !== at.host) continue;
    const n = home.segments.length;
    if (!home.segments.every((s, i) => at.segments[i] === s)) continue;
    if (at.segments[n] === MARKER[repo.host] && isNumber(at.segments[n + 1]))
      return { added: true, repo, pr: Number(at.segments[n + 1]) };
  }
  return {
    added: false,
    name: nameIn(at, marker),
    pr: Number(at.segments[marker + 1]),
  };
}
