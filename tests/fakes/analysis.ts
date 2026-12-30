// Runs the review analysis on in-memory files with a scripted model.
import assert from "node:assert/strict";
import { applyPatch, createTwoFilesPatch } from "diff";
import type { ModelAnswer } from "../../src/server/models.ts";
import type { CheckKind } from "../../src/server/reviewChecks.ts";
import { placeFindings } from "../../src/server/review.ts";
import { analyze } from "../../src/server/analysis.ts";
import { evidenceReader } from "../../src/server/evidence.ts";
import { defaultSettings } from "../../src/shared/types.ts";
import type {
  HostClient,
  RepoRef,
  ChangedFile,
} from "../../src/server/hosts/types.ts";

export function change(
  path: string,
  before?: string,
  after?: string,
): ChangedFile {
  const diff = createTwoFilesPatch(path, path, before ?? "", after ?? "");
  const hunk = diff.indexOf("@@");
  const patch = hunk < 0 ? "" : diff.slice(hunk);
  return {
    path,
    status:
      before === undefined
        ? "added"
        : after === undefined
          ? "removed"
          : "modified",
    patch,
    additions: patch.split("\n").filter((l) => l.startsWith("+")).length,
    deletions: patch.split("\n").filter((l) => l.startsWith("-")).length,
  };
}

export async function replay(
  files: ChangedFile[],
  base: Record<string, string>,
  ask?: (
    system: string,
    user: string,
    checkState?: boolean,
    checks?: CheckKind[],
  ) => Promise<ModelAnswer>,
  ignorePaths: string[] = [],
  instructions = "",
) {
  const reads: string[] = [];
  const prompts: { system: string; user: string }[] = [];
  const client: Pick<HostClient, "listFiles" | "readFile"> = {
    listFiles: async () => Object.keys(base),
    readFile: async (_repo, ref, path) => {
      reads.push(path);
      if (ref === "head") {
        const file = files.find((f) => f.path === path);
        const old = base[file?.previousPath ?? path] ?? "";
        const content = file?.patch ? applyPatch(old, file.patch) : old;
        assert.notEqual(content, false);
        return { content: String(content), sha: ref };
      }
      assert.equal(ref, "target");
      return { content: base[path], sha: "target" };
    },
  };
  const repo: RepoRef = {
    connectionId: "fake",
    externalId: "fake",
    name: "example/app",
    defaultBranch: "main",
    extra: {},
  };
  const settings = defaultSettings();
  const result = await analyze({
    files,
    settings,
    options: { diagram: true },
    memory: { issues: [], dependencies: [], incomplete: false },
    maxChars: 120000,
    scope: "full",
    summaryOnly: false,
    pull: {
      number: 1,
      headSha: "head",
      baseSha: "target",
      state: "open",
      title: "Update",
      body: "",
      author: "dev",
      authorIsBot: false,
      draft: false,
      sourceBranch: "topic",
      targetBranch: "main",
      labels: [],
      url: "",
    },
    sources: async () =>
      instructions
        ? [
            {
              role: "instructions",
              path: "DIFFBADGER.md",
              imports: [],
              text: instructions,
              status: "found",
            },
          ]
        : [],
    evidence: evidenceReader(
      client,
      repo,
      "target",
      [...settings.ignorePaths, ...ignorePaths],
      new Set(files.map((f) => f.path)),
      { sha: "head", files: async () => files },
    ),
    ask: async (system, user, _verification, checkState, checks) => {
      prompts.push({ system, user });
      return ask
        ? await ask(system, user, checkState, checks)
        : {
            summary: "Reviewed",
            findings: [],
            inputTokens: 10,
            outputTokens: 1,
          };
    },
  });
  const findings = placeFindings(result.raw, settings, result.plan, false);
  return { result, reads, prompts, findings };
}
