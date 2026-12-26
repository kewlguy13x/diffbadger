// The real DiffBadger server wired to the fake GitHub, Azure DevOps and model
// servers, with seeded repositories. Used by the browser tests.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../../src/server/config.ts";
import { openStore } from "../../src/server/db.ts";
import { sealer as makeSealer } from "../../src/server/secrets.ts";
import { createService } from "../../src/server/service.ts";
import { buildApp } from "../../src/server/app.ts";
import { startFakeGitHub } from "./github.ts";
import { startFakeAzure } from "./azure.ts";
import { startFakeModel } from "./model.ts";

export const SETUP_CODE = "test-setup-code";
export const ANTHROPIC_KEY = "sk-test-anthropic-0001";

const APP_TS =
  "export function add(a: number, b: number) {\n  return a + b;\n}\n";

export async function startStack(opts: { port: number; webhooks: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "diffbadger-e2e-"));
  const github = await startFakeGitHub({ appOwner: "acme" });
  const azure = await startFakeAzure({ org: "contoso" });
  const model = await startFakeModel();
  const { port } = opts;
  const config = loadConfig({
    DIFFBADGER_DATA: dir,
    PORT: String(port),
    DIFFBADGER_PUBLIC_URL: `http://127.0.0.1:${port}`,
    DIFFBADGER_PORTAL_DIR: "dist/portal",
    DIFFBADGER_GITHUB_API_URL: github.apiUrl,
    DIFFBADGER_GITHUB_WEB_URL: github.webUrl,
    DIFFBADGER_AZURE_LOGIN_URL: azure.loginUrl,
    DIFFBADGER_ANTHROPIC_URL: model.url,
    DIFFBADGER_OPENAI_URL: model.openaiUrl,
    DIFFBADGER_PRICES_URL: model.pricesUrl,
    DIFFBADGER_UPDATES_URL: model.updatesUrl,
    DIFFBADGER_POLL_SECONDS: "30",
    DIFFBADGER_WEBHOOKS: opts.webhooks ? "on" : "off",
  });
  const store = openStore(join(dir, "diffbadger.db"));
  const sealer = makeSealer(randomBytes(32));
  const log = () => {};
  const service = createService({ store, config, sealer, log });
  const app = await buildApp({
    config,
    store,
    sealer,
    service,
    setupToken: SETUP_CODE,
  });
  await app.listen({ port, host: "127.0.0.1" });
  service.start();
  // Prices up front, so the browser run shows costs at once.
  await service.syncPrices();

  const widgets = github.createRepo({
    owner: "acme",
    name: "widgets",
    files: {
      "AGENTS.md": "Use tabs. Keep functions small.\n",
      "DIFFBADGER.md":
        "# Review instructions\n\nFocus on correctness and missing input validation.\n",
      "src/app.ts": APP_TS,
      "src/api/AGENTS.md": "API handlers validate every input.\n",
    },
    labels: [
      { name: "no-review", description: "DiffBadger skips it" },
      { name: "bug" },
    ],
  });
  github.createRepo({
    owner: "acme",
    name: "docs",
    files: { "README.md": "Docs\n" },
  });
  github.setPermission(widgets, "dev", "write");
  const api = azure.createRepo({
    project: "Platform",
    name: "api",
    files: { "AGENTS.md": "Prefer small functions.\n", "src/svc.ts": APP_TS },
  });

  return {
    config,
    store,
    service,
    github,
    azure,
    model,
    repos: { widgets, api },
    // Let DiffBadger catch up with what the fakes just did: webhooks are sent
    // already, polling needs a check. Then wait for the reviews.
    async sync() {
      await github.settle();
      if (!config.webhooks) await service.poll();
      await service.drain(20_000);
      await github.settle();
    },
    async close() {
      await service.stop();
      await github.settle();
      await app.close();
      store.close();
      await Promise.all([github.close(), azure.close(), model.close()]);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
