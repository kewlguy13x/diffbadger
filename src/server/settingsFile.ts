// The repository settings file (.diffbadger.yml): the rules for a repository's
// review settings, reading them from the file, and writing them as one.
import { parse, stringify, YAMLParseError } from "yaml";
import { z } from "zod";
import {
  SEVERITIES,
  fileBaseSettings,
  settingsFromFile,
  type Settings,
} from "../shared/types.ts";

const largePr = z.strictObject({
  enabled: z.boolean(),
  maxLines: z.number().int().min(1).max(1_000_000),
  action: z.enum(["skip", "summary"]),
});

// The same rules apply to settings saved in DiffBadger and to the file.
export const settingsSchema = z.object({
  drafts: z.enum(["wait", "review"]),
  optInLabel: z.string().max(100),
  githubReviewApprover: z
    .string()
    .trim()
    .max(100)
    .regex(/^[a-zA-Z0-9_-]*$/)
    .default(""),
  branches: z.array(z.string().min(1).max(200)).max(50),
  rereviewOnPush: z.boolean(),
  rereviewScope: z.enum(["incremental", "full"]),
  settleMinutes: z.number().int().min(0).max(120),
  fullOnForcePush: z.boolean(),
  commands: z.boolean(),
  ignorePaths: z.array(z.string().min(1).max(300)).max(200),
  skipBots: z.boolean(),
  bots: z.array(z.string().min(1).max(200)).max(100),
  largePr,
  skipLabel: z.string().max(100),
  commentMode: z.enum(["summary", "inline", "both"]),
  maxComments: z.number().int().min(0).max(50),
  minSeverity: z.enum(SEVERITIES as [string, ...string[]]),
  suggestFixes: z.boolean(),
});

// Every setting is optional in the file, and a misspelled one is an error
// rather than silently ignored.
const fileSchema = settingsSchema
  .partial()
  .extend({ largePr: largePr.partial().optional() })
  .strict();

const MAX_SETTINGS_FILE_BYTES = 64 * 1024;

export function parseSettingsFile(
  text: string,
): { ok: true; settings: Settings } | { ok: false; error: string } {
  if (Buffer.byteLength(text) > MAX_SETTINGS_FILE_BYTES)
    return {
      ok: false,
      error: `The file is larger than ${MAX_SETTINGS_FILE_BYTES / 1024} KB`,
    };
  let data: unknown;
  try {
    data = parse(text, { maxAliasCount: 50 });
  } catch (e) {
    const message =
      e instanceof YAMLParseError
        ? e.message.split("\n")[0]
        : "The file is not valid YAML";
    return { ok: false, error: message };
  }
  // An empty file, or one with only comments, keeps every default.
  if (data === null || data === undefined)
    return { ok: true, settings: settingsFromFile({}) };
  if (typeof data !== "object" || Array.isArray(data))
    return {
      ok: false,
      error: "The file must list settings by name, such as minSeverity: high",
    };
  const result = fileSchema.safeParse(data);
  if (!result.success)
    return {
      ok: false,
      error: result.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".") || "file"}: ${i.message}`)
        .join("; "),
    };
  return {
    ok: true,
    settings: settingsFromFile(
      result.data as Parameters<typeof settingsFromFile>[0],
    ),
  };
}

const GROUPS: { title: string; keys: (keyof Settings)[] }[] = [
  {
    title: "Triggers",
    keys: [
      "drafts",
      "optInLabel",
      "githubReviewApprover",
      "branches",
      "rereviewOnPush",
      "rereviewScope",
      "settleMinutes",
      "fullOnForcePush",
      "commands",
    ],
  },
  {
    title: "Skipping",
    keys: ["ignorePaths", "skipBots", "bots", "largePr", "skipLabel"],
  },
  {
    title: "Comments",
    keys: ["commentMode", "maxComments", "minSeverity", "suggestFixes"],
  },
];

// The file for these settings: only what differs from the defaults, grouped
// like the tabs in DiffBadger.
export function settingsYaml(settings: Settings) {
  const base = fileBaseSettings();
  const lines = [
    "# DiffBadger review settings, read from the default branch.",
    "# A setting left out uses the recommended default. While this file is",
    "# valid, these settings are locked in DiffBadger.",
  ];
  let any = false;
  for (const group of GROUPS) {
    const changed: Record<string, unknown> = {};
    for (const key of group.keys)
      if (JSON.stringify(settings[key]) !== JSON.stringify(base[key]))
        changed[key] = settings[key];
    if (!Object.keys(changed).length) continue;
    any = true;
    lines.push("", `# ${group.title}`, stringify(changed).trimEnd());
  }
  if (!any) lines.push("", "# Every setting is at its recommended default.");
  return lines.join("\n") + "\n";
}
