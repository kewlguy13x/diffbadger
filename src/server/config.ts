// Service settings from the environment. Every value has a working default for
// local development; production sets DIFFBADGER_PUBLIC_URL at least.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const fromRoot = (path: string) => {
  const file = new URL("../../" + path, import.meta.url);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
};

// A release is its number. A development version also names the commit that
// npm run build recorded, to tell one build from the next.
export const versionLabel = (version: string, commit: string) =>
  version.endsWith("-dev") && commit ? `${version} (${commit})` : version;

export const VERSION = versionLabel(
  (JSON.parse(fromRoot("package.json")) as { version: string }).version,
  fromRoot("dist/commit.txt"),
);

export type Config = {
  dataDir: string;
  port: number;
  bind: string;
  // Address the host and the browser use to reach DiffBadger. Webhook and
  // GitHub App callback URLs are built from it.
  publicUrl: string;
  // Folder with the built portal, or null to serve the API only.
  portalDir: string | null;
  githubApiUrl: string;
  githubWebUrl: string;
  // Microsoft sign-in, for Azure DevOps service principals.
  azureLoginUrl: string;
  anthropicUrl: string;
  openaiUrl: string;
  // Off for a LAN-only install the hosts cannot reach: no webhooks are set up
  // and polling finds every change, comments included.
  webhooks: boolean;
  pollSeconds: number; // how often to check open pull requests
  setupToken?: string; // fixed first-run token instead of a generated one
  maxDiffChars: number; // diff text per review batch
  // Addresses of reverse proxies in front of DiffBadger (comma-separated IPs or
  // CIDRs). Only then is X-Forwarded-For used to tell sign-in attempts apart;
  // otherwise each connection's own address is.
  trustedProxy: string | null;
  // Where model prices are pulled from, daily; null when turned off.
  pricesUrl: string | null;
  // Where the latest release is looked up, daily; null when turned off.
  updatesUrl: string | null;
};

// LiteLLM's public list of per-token prices for each provider's models.
const DEFAULT_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const DEFAULT_UPDATES_URL =
  "https://api.github.com/repos/kewlguy13x/diffbadger/releases/latest";

const isOff = (value = "") =>
  ["off", "false", "0", "no"].includes(value.trim().toLowerCase());

// A whole number within bounds; a typo must not turn into a 1 ms polling
// loop or a diff limit that makes every review empty.
function whole(
  name: string,
  raw: string,
  min: number,
  max: number,
  unit: string,
) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max)
    throw Error(
      `${name} must be a whole number of ${unit} from ${min} to ${max}`,
    );
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = whole("PORT", env.PORT || "3000", 1, 65_535, "a port");
  const trim = (url: string) => url.replace(/\/+$/, "");
  return {
    dataDir: resolve(env.DIFFBADGER_DATA ?? "volatile/data"),
    port,
    bind: env.BIND ?? "127.0.0.1",
    publicUrl: trim(env.DIFFBADGER_PUBLIC_URL || `http://127.0.0.1:${port}`),
    portalDir:
      env.DIFFBADGER_PORTAL === "0"
        ? null
        : resolve(env.DIFFBADGER_PORTAL_DIR ?? "dist/portal"),
    githubApiUrl: trim(
      env.DIFFBADGER_GITHUB_API_URL ?? "https://api.github.com",
    ),
    githubWebUrl: trim(env.DIFFBADGER_GITHUB_WEB_URL ?? "https://github.com"),
    azureLoginUrl: trim(
      env.DIFFBADGER_AZURE_LOGIN_URL ?? "https://login.microsoftonline.com",
    ),
    anthropicUrl: trim(
      env.DIFFBADGER_ANTHROPIC_URL ?? "https://api.anthropic.com",
    ),
    openaiUrl: trim(env.DIFFBADGER_OPENAI_URL ?? "https://api.openai.com/v1"),
    webhooks: !isOff(env.DIFFBADGER_WEBHOOKS),
    pollSeconds: whole(
      "DIFFBADGER_POLL_SECONDS",
      env.DIFFBADGER_POLL_SECONDS ||
        (isOff(env.DIFFBADGER_WEBHOOKS) ? "60" : "300"),
      15,
      86_400,
      "seconds",
    ),
    setupToken: env.DIFFBADGER_SETUP_TOKEN || undefined,
    maxDiffChars: whole(
      "DIFFBADGER_MAX_DIFF_CHARS",
      env.DIFFBADGER_MAX_DIFF_CHARS || "200000",
      1_000,
      10_000_000,
      "characters",
    ),
    trustedProxy: env.DIFFBADGER_TRUSTED_PROXY?.trim() || null,
    pricesUrl: isOff(env.DIFFBADGER_PRICES_URL)
      ? null
      : env.DIFFBADGER_PRICES_URL?.trim() || DEFAULT_PRICES_URL,
    updatesUrl: isOff(env.DIFFBADGER_UPDATES_URL)
      ? null
      : env.DIFFBADGER_UPDATES_URL?.trim() || DEFAULT_UPDATES_URL,
  };
}
