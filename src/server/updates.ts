// The daily check for a newer DiffBadger release. It only reads the latest
// release's number from GitHub; nothing about this install is sent, and
// updating stays a manual step.
const RELEASES = "https://github.com/kewlguy13x/diffbadger/releases/tag/";

// "0.1.1" or "v0.1.1" as numbers, or null for anything else.
function parts(version: string) {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(version);
  return m ? m.slice(1).map(Number) : null;
}

// Whether a release is newer than the running version. A development version
// comes before the release it leads to: 0.2.0-dev < 0.2.0.
export function isNewer(release: string, running: string) {
  const dev = /^(\S+)-dev\b/.exec(running);
  const a = parts(release);
  const b = parts(dev ? dev[1] : running);
  if (!a || !b) return false;
  for (const [i, n] of a.entries()) if (n !== b[i]) return n > b[i];
  return !!dev;
}

// The release's own page. Built here, so the answer cannot point the console
// anywhere else.
export const releaseUrl = (version: string) => `${RELEASES}v${version}`;

// The latest release's number, without the v.
export async function fetchLatestRelease(
  url: string,
  timeoutMs = 20_000,
): Promise<string> {
  const res = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "diffbadger",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw Error(`The release check answered ${res.status}`);
  const body = (await res.json().catch(() => null)) as {
    tag_name?: unknown;
  } | null;
  const numbers =
    typeof body?.tag_name === "string" ? parts(body.tag_name) : null;
  if (!numbers) throw Error("The release check named no version");
  return numbers.join(".");
}
