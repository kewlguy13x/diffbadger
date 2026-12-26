// Starts DiffBadger: storage, the review service and the HTTP server.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadConfig, VERSION } from "./config.ts";
import { openStore } from "./db.ts";
import { loadKey, sealer as makeSealer } from "./secrets.ts";
import { createService } from "./service.ts";
import { buildApp } from "./app.ts";

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const store = openStore(join(config.dataDir, "diffbadger.db"));
const sealer = makeSealer(loadKey(config.dataDir));
const log = (message: string, data?: Record<string, unknown>) =>
  console.log(
    JSON.stringify({ time: new Date().toISOString(), message, ...data }),
  );
const service = createService({ store, config, sealer, log });

// First run: a one-time code from the server log proves the person setting the
// admin password can see this server, not just reach its port.
const setupToken = config.setupToken ?? randomBytes(9).toString("base64url");
if (!store.getMeta("admin_password"))
  console.log(
    `\nFirst run: open ${config.publicUrl} and enter setup code ${setupToken}\n`,
  );

const app = await buildApp({ config, store, sealer, service, setupToken });
await app.listen({ port: config.port, host: config.bind });
service.start();
log("listening", {
  version: VERSION,
  url: config.publicUrl,
  bind: `${config.bind}:${config.port}`,
});

const shutdown = async () => {
  await Promise.all([service.stop(), app.close()]);
  store.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
