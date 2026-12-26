// The skip lists a new repository starts with: of the common lockfiles,
// generated files and dependency bots, only those that apply to it.

import { DEFAULT_IGNORES, SETTINGS_FILE } from "../shared/types.ts";
import type { HostClient, RepoRef } from "./hosts/types.ts";
import { ignoreMatcher } from "./review.ts";

// Dependency bots and the config files that switch them on. A bot also counts
// when it opened a pull request recently, which covers Dependabot security
// updates (no config file) and Renovate configured inside package.json.
const COMMON_BOTS: { name: string; config: string[] }[] = [
  {
    name: "dependabot[bot]",
    config: [".github/dependabot.yml", ".github/dependabot.yaml"],
  },
  {
    name: "renovate[bot]",
    config: [
      "renovate.json",
      "renovate.json5",
      ".renovaterc",
      ".renovaterc.json",
      ".renovaterc.json5",
      ".github/renovate.json",
      ".github/renovate.json5",
      ".gitlab/renovate.json",
      ".gitlab/renovate.json5",
    ],
  },
];

// The common ignore patterns that match at least one of these files.
export function presentIgnores(files: string[]): string[] {
  return DEFAULT_IGNORES.filter((pattern) => {
    const matches = ignoreMatcher([pattern]);
    return files.some(matches);
  });
}

// The common bots configured in these files or seen among recent authors.
export function presentBots(files: string[], recentBots: string[]): string[] {
  const have = new Set(files);
  const seen = new Set(recentBots);
  return COMMON_BOTS.filter(
    (b) => seen.has(b.name) || b.config.some((f) => have.has(f)),
  ).map((b) => b.name);
}

// Read the repository's files at its default branch and its recent authors:
// the skip lists it starts with, and whether it keeps its settings in a
// settings file. A list that cannot be read counts as empty: nothing is added
// on a guess.
export async function inspectRepo(client: HostClient, ref: RepoRef) {
  const [files, authors] = await Promise.all([
    client.listFiles(ref, ref.defaultBranch).catch(() => [] as string[]),
    client.recentAuthors(ref).catch(() => []),
  ]);
  const bots = presentBots(
    files,
    authors.filter((a) => a.bot).map((a) => a.name),
  );
  return {
    skips: {
      ignorePaths: presentIgnores(files),
      skipBots: bots.length > 0,
      bots,
    },
    settingsFile: files.includes(SETTINGS_FILE),
  };
}
