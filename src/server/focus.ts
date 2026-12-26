// Only parse sections in the trusted review instructions. Matching PR paths
// select existing text, never supply text for the system message.
import type { Source } from "../shared/prompt.ts";
import { ignoreMatcher } from "./review.ts";

const literals = (line: string) =>
  Array.from(line.matchAll(/`([^`]+)`/g), (match) => match[1]);

// Fenced examples remain readable but must not change scope or request reads.
export function* instructionLines(text: string) {
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = "";
      yield { line, directive: false };
    } else if (marker) {
      fence = marker[1];
      yield { line, directive: false };
    } else {
      yield { line, directive: !/^(?: {4}|\t)/.test(line) };
    }
  }
}

export function focus(sources: Source[], paths: string[]) {
  const comparisons = new Map<string, Set<string>>();
  const selected = sources.flatMap((source) => {
    if (source.scope && !paths.some((p) => p.startsWith(source.scope!)))
      return [];
    if (source.role !== "instructions") return [source];
    const lines: string[] = [];
    let matching: string[] | undefined;
    for (const { line, directive } of instructionLines(source.text)) {
      if (directive && line.startsWith("## ")) {
        const patterns = line.startsWith("## Paths `") ? literals(line) : [];
        matching = patterns.length
          ? paths.filter(ignoreMatcher(patterns))
          : undefined;
      }
      if (matching && !matching.length) continue;
      lines.push(line);
      if (!directive || !matching || !line.startsWith("Compare with `"))
        continue;
      for (const other of literals(line)) {
        const owners = comparisons.get(other) ?? new Set<string>();
        for (const path of matching) if (path !== other) owners.add(path);
        if (owners.size) comparisons.set(other, owners);
      }
    }
    const text = lines.join("\n").trimEnd();
    return text ? [{ ...source, text }] : [];
  });
  return { selected, comparisons };
}
