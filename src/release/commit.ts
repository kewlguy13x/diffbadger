import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The checked-out commit, shortened, or "" outside a Git checkout. Reads Git's
// own files because the Docker build has no git command.
export function headCommit(root: string): string {
  const read = (path: string) => {
    const file = join(root, ".git", path);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  try {
    const head = read("HEAD").trim();
    const ref = head.match(/^ref: (refs\/heads\/\S+)$/)?.[1];
    const id = !ref
      ? head
      : read(ref).trim() ||
        read("packed-refs")
          .split("\n")
          .find((line) => line.endsWith(" " + ref))
          ?.split(" ")[0];
    return id && /^[0-9a-f]{40,64}$/.test(id) ? id.slice(0, 7) : "";
  } catch {
    return ""; // .git is a file in a linked worktree
  }
}
