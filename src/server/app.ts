// HTTP API for the portal, webhook receivers and the built portal itself.
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import {
  randomBytes,
  randomUUID,
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { existsSync } from "node:fs";
import { z } from "zod";
import { VERSION, type Config } from "./config.ts";
import type { Store } from "./db.ts";
import { hashPassword, checkPassword, type Sealer } from "./secrets.ts";
import { errorText, type Service, type ConnectionConfig } from "./service.ts";
import { testRoute, type ModelRoute } from "./models.ts";
import { presentIgnores, inspectRepo } from "./defaults.ts";
import { settingsSchema, settingsYaml } from "./settingsFile.ts";
import {
  convertManifest,
  githubManifest,
  installUrl,
  manifestFormUrl,
  parseGitHubWebhook,
  createGitHubClient,
} from "./hosts/github.ts";
import { createAzureClient, parseAzureWebhook } from "./hosts/azure.ts";
import {
  isClientId,
  isTenantId,
  type AzureCredential,
} from "./hosts/azureAuth.ts";
import { baselinePendingKey } from "./polling.ts";
import { HttpError } from "./context.ts";
import { findPull } from "./pullCheck.ts";
import type { HostEvent, RepoRef } from "./hosts/types.ts";
import {
  DEFAULT_CONTEXT_PATHS,
  DEFAULT_INSTRUCTIONS_PATH,
  REASONING_EFFORTS,
  SETTINGS_FILE,
  defaultSettings,
  priceOf,
  type AvailableRepo,
  type OpenPr,
  type ProviderKind,
  type Snapshot,
  type Suggestion,
} from "../shared/types.ts";

const COOKIE = "diffbadger_session";
const SESSION_DAYS = 14;
// Marks a browser that has signed in before. It never signs anyone in.
const DEVICE_COOKIE = "diffbadger_device";
const DEVICE_DAYS = 365;
const DAY = 86_400_000;

// A path inside the repository: no leading slash and no . or .. segments,
// which could otherwise walk a host API URL to another endpoint.
const repoPath = z
  .string()
  .min(1)
  .max(300)
  .regex(/^[^\0\\]+$/)
  .refine(
    (p) =>
      !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "."),
    "must be a path inside the repository",
  );
const repoPatch = z
  .object({
    options: z
      .object({
        shadow: z.boolean().optional(),
        diagram: z.boolean().optional(),
        linkedItems: z.boolean().optional(),
        reasoningEffort: z.enum(REASONING_EFFORTS).nullish(),
        rules: z.string().max(4000).optional(),
        fallback: z
          .object({
            providerId: z.string().min(1),
            model: z.string().trim().min(1).max(200),
          })
          .strict()
          .nullish(),
      })
      .strict(),
    enabled: z.boolean(),
    providerId: z.string(),
    model: z.string().min(1).max(200),
    instructionsPath: repoPath,
    contextPaths: z.array(repoPath).max(20),
    nestedContext: z.boolean(),
    settings: settingsSchema,
  })
  .partial()
  .strict();

const header = (req: FastifyRequest, name: string) => {
  const value = req.headers[name];
  return typeof value === "string" && value ? value : undefined;
};

const providerKind = z.enum(["Anthropic", "OpenAI", "OpenAI-compatible"]);

export async function buildApp(opts: {
  config: Config;
  store: Store;
  sealer: Sealer;
  service: Service;
  setupToken: string;
  logger?: boolean;
  // The pause between sign-in attempts under the brake; tests shorten it.
  brakePauseMs?: number;
}) {
  const { config, store, sealer, service } = opts;
  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: 2 * 1024 * 1024,
    // Forwarded protocol and host only pick the cookie's Secure flag and the
    // address GitHub returns to, so any proxy may set them. The client
    // address is trusted only from configured proxies.
    trustProxy: config.trustedProxy ?? true,
  });
  await app.register(cookie);
  // A browser that signed in before carries a signed device cookie. Its
  // attempts are counted on their own and skip the brake below, so a stranger's
  // wrong guesses cannot keep the admin out. It still needs the password. The
  // signature covers the stored password, so changing it voids every cookie.
  const signDevice = (id: string) =>
    sealer.derive(`device:${id}:${store.getMeta("admin_password")}`);
  function knownDevice(req: FastifyRequest) {
    const [id, given, extra] = (req.cookies[DEVICE_COOKIE] ?? "").split(".");
    if (!id || !given || extra !== undefined) return null;
    const a = createHash("sha256").update(given).digest();
    const b = createHash("sha256").update(signDevice(id)).digest();
    return timingSafeEqual(a, b) ? id : null;
  }
  // Otherwise counted per client: the connection's own address, or the
  // forwarded one when it came through a configured proxy. Never a header any
  // client can set.
  await app.register(rateLimit, {
    global: false,
    keyGenerator: (req) => {
      const device = knownDevice(req);
      if (device) return `device:${device}`;
      return (
        (config.trustedProxy ? req.ip : req.socket.remoteAddress) ?? "unknown"
      );
    },
  });
  // Every failed sign-in or setup attempt, from anywhere. Past the limit,
  // attempts are taken one at a time with a pause between them, so guessing
  // from many addresses stays slow while the right password still gets in.
  const failures: number[] = [];
  const FAILURE_WINDOW_MS = 10 * 60_000;
  const MAX_FAILURES = 30;
  const BRAKE_PAUSE_MS = opts.brakePauseMs ?? 2_000;
  const MAX_WAITING = 20;
  let waiting = 0;
  let queue: Promise<void> = Promise.resolve();
  const underBrake = () => {
    const since = Date.now() - FAILURE_WINDOW_MS;
    while (failures.length && failures[0] < since) failures.shift();
    return failures.length >= MAX_FAILURES;
  };
  async function attempt<T>(check: () => Promise<T>): Promise<T> {
    if (!underBrake()) return check();
    if (waiting >= MAX_WAITING)
      throw new HttpError(429, "Too many sign-in attempts. Try again shortly.");
    waiting++;
    const turn = queue.then(
      () => new Promise<void>((r) => setTimeout(r, BRAKE_PAUSE_MS)),
    );
    queue = turn;
    try {
      await turn;
      return await check();
    } finally {
      waiting--;
    }
  }

  // The console may be opened by name over HTTPS (Tailscale Serve, a proxy)
  // or by IP over plain HTTP on the LAN, so both follow the request itself.
  // trustProxy lets X-Forwarded-Proto and X-Forwarded-Host count.
  const originOf = (req: FastifyRequest) => `${req.protocol}://${req.host}`;
  const isSetup = () => !store.getMeta("admin_password");

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "same-origin");
    reply.header(
      "content-security-policy",
      `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${new URL(config.githubWebUrl).origin}`,
    );
  });

  app.setErrorHandler((error, _req, reply) => {
    const e = error as {
      status?: number;
      statusCode?: number;
      message?: string;
    };
    if (error instanceof HttpError)
      return reply.code(error.status).send({ error: error.message });
    if (error instanceof z.ZodError)
      return reply.code(400).send({
        error:
          "Invalid request: " +
          error.issues
            .map((i) => `${i.path.join(".")} ${i.message}`)
            .join("; "),
      });
    if (e.statusCode && e.statusCode < 500)
      return reply.code(e.statusCode).send({ error: e.message });
    // Host and provider failures carry a status and a message safe to show.
    if (typeof e.status === "number")
      return reply.code(502).send({ error: errorText(error) });
    app.log.error(error);
    return reply
      .code(500)
      .send({ error: "Something went wrong on the server" });
  });

  // ---------- auth ----------

  const signedIn = (req: FastifyRequest) => {
    const id = req.cookies[COOKIE];
    return !!id && store.sessionValid(id);
  };

  // Every /api route except sign-in needs a session; changes also need the
  // portal's header, which a cross-site form or image cannot send.
  app.addHook("onRequest", async (req) => {
    // Browsers send origin-form targets. An absolute-form target
    // ("GET http://x/api/...") is refused rather than reasoned about.
    if (!req.url.startsWith("/"))
      throw new HttpError(400, "Bad request target");
    // Decide by the route Fastify matched, never the URL text: the router
    // decodes the path, so /%61pi/snapshot reaches /api/snapshot.
    const path = req.routeOptions.url;
    if (!path?.startsWith("/api/")) return;
    if (["/api/session", "/api/setup", "/api/login"].includes(path)) {
      if (req.method !== "GET" && req.headers["x-diffbadger"] !== "1")
        throw new HttpError(403, "Missing request header");
      return;
    }
    if (!signedIn(req)) throw new HttpError(401, "Sign in first");
    if (req.method !== "GET" && req.headers["x-diffbadger"] !== "1")
      throw new HttpError(403, "Missing request header");
  });

  function startSession(reply: FastifyReply) {
    const id = randomBytes(32).toString("base64url");
    store.createSession(id, SESSION_DAYS);
    reply.setCookie(COOKIE, id, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: reply.request.protocol === "https",
      maxAge: SESSION_DAYS * 86_400,
    });
    // The same ID stays with a browser, so signing in again does not reset
    // its attempts.
    const device =
      knownDevice(reply.request) ?? randomBytes(16).toString("base64url");
    reply.setCookie(DEVICE_COOKIE, `${device}.${signDevice(device)}`, {
      path: "/api/login",
      httpOnly: true,
      sameSite: "strict",
      secure: reply.request.protocol === "https",
      maxAge: DEVICE_DAYS * 86_400,
    });
  }

  app.get("/api/session", async (req) => ({
    setup: isSetup(),
    signedIn: signedIn(req),
  }));

  const tokenMatches = (given: string) => {
    const a = createHash("sha256").update(given.trim()).digest();
    const b = createHash("sha256").update(opts.setupToken).digest();
    return timingSafeEqual(a, b);
  };

  app.post(
    "/api/setup",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = z
        .object({ token: z.string(), password: z.string().min(10).max(200) })
        .parse(req.body);
      if (!isSetup())
        throw new HttpError(
          409,
          "DiffBadger is already set up. Sign in instead.",
        );
      const right = await attempt(async () => tokenMatches(body.token));
      if (!right) {
        failures.push(Date.now());
        throw new HttpError(
          403,
          "That setup code is not right. It is printed in the server log.",
        );
      }
      if (!isSetup())
        throw new HttpError(
          409,
          "DiffBadger is already set up. Sign in instead.",
        );
      store.setMeta("admin_password", await hashPassword(body.password));
      startSession(reply);
      return { ok: true };
    },
  );

  app.post(
    "/api/login",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = z.object({ password: z.string().max(200) }).parse(req.body);
      const stored = store.getMeta("admin_password");
      const check = async () =>
        !!stored && (await checkPassword(body.password, stored));
      const right = await (knownDevice(req) ? check() : attempt(check));
      if (!right) {
        failures.push(Date.now());
        throw new HttpError(401, "Wrong password");
      }
      startSession(reply);
      return { ok: true };
    },
  );

  app.post("/api/logout", async (req, reply) => {
    const id = req.cookies[COOKIE];
    if (id) store.deleteSession(id);
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.post("/api/password", async (req) => {
    const body = z
      .object({ current: z.string(), password: z.string().min(10).max(200) })
      .parse(req.body);
    const stored = store.getMeta("admin_password");
    if (!stored || !(await checkPassword(body.current, stored)))
      throw new HttpError(401, "Current password is wrong");
    store.setMeta("admin_password", await hashPassword(body.password));
    store.deleteAllSessions();
    return { ok: true };
  });

  // ---------- snapshot ----------

  // The portal asks for this every 20 seconds. A weak ETag lets the browser
  // revalidate it instead of downloading it again when nothing changed.
  app.get("/api/snapshot", async (req, reply) => {
    const body = JSON.stringify(snapshot());
    const tag = `W/"${createHash("sha256").update(body).digest("base64url")}"`;
    reply.header("cache-control", "private, no-cache").header("etag", tag);
    const asked = req.headers["if-none-match"]?.split(",").map((t) => t.trim());
    if (asked?.includes(tag)) return reply.code(304).send();
    return reply.type("application/json; charset=utf-8").send(body);
  });

  function snapshot(): Snapshot {
    const since = (days: number) =>
      new Date(Date.now() - days * DAY).toISOString();
    const providers = store.providers();
    const repos = store.repos().map(present);
    // Posted comments are read one review at a time, when shown.
    const reviews = store
      .reviews(since(90))
      .map(({ posted: _posted, ...v }) => v);
    // Only the prices of models on offer or in use, not the whole list.
    const all = service.prices();
    const wanted = new Set([
      ...providers.flatMap((p) => p.models ?? []),
      ...repos.map((r) => r.model),
      ...reviews.flatMap((v) => [
        v.model,
        ...(v.usage ?? []).map((c) => c.model ?? v.model),
      ]),
    ]);
    const models: Snapshot["prices"]["models"] = {};
    for (const m of wanted) {
      const price = priceOf(all.models, m);
      if (price) models[m] = price;
    }
    return {
      version: VERSION,
      update: service.update(),
      delivery: { webhooks: config.webhooks, pollSeconds: config.pollSeconds },
      prices: { at: all.at, models },
      providers,
      connections: store.connections(),
      repos,
      reviews,
      feedback: store.feedback(),
      events: store.events(since(30)),
    };
  }

  // ---------- providers ----------

  const urls = {
    anthropicUrl: config.anthropicUrl,
    openaiUrl: config.openaiUrl,
  };
  // Test a key by listing its models; the list feeds the model picker.
  async function check(route: ModelRoute) {
    const at = new Date().toISOString();
    try {
      const { detail, models } = await testRoute(
        route,
        urls,
        service.notChat(),
      );
      return { ok: true, at, detail, models };
    } catch (e) {
      return { ok: false, at, detail: errorText(e), models: undefined };
    }
  }
  const checkOnly = ({
    ok,
    at,
    detail,
  }: Awaited<ReturnType<typeof check>>) => ({
    ok,
    at,
    detail,
  });

  app.post("/api/providers", async (req) => {
    const body = z
      .object({
        kind: providerKind,
        label: z.string().max(100).default(""),
        key: z.string().min(8).max(500),
        baseUrl: z.string().url().max(500).optional(),
      })
      .parse(req.body);
    const kind = body.kind as ProviderKind;
    if (kind === "OpenAI-compatible" && !body.baseUrl)
      throw new HttpError(400, "Add the endpoint's base URL");
    const key = body.key.trim();
    const result = await check({ kind, key, baseUrl: body.baseUrl });
    if (!result.ok) throw new HttpError(400, result.detail);
    const id = store.addProvider({
      kind,
      label: body.label.trim() || kind,
      keySealed: sealer.seal(key),
      keyTail: key.slice(-4),
      baseUrl: kind === "OpenAI-compatible" ? body.baseUrl : undefined,
      check: checkOnly(result),
    });
    store.setProviderModels(id, result.models ?? []);
    return store.providers().find((p) => p.id === id);
  });

  const providerOr404 = (id: string) => {
    const p = store.provider(id);
    if (!p) throw new HttpError(404, "That API key was removed");
    return p;
  };

  app.post("/api/providers/:id/test", async (req) => {
    const p = providerOr404((req.params as { id: string }).id);
    const result = await check({
      kind: p.kind,
      key: sealer.open(p.keySealed),
      baseUrl: p.baseUrl,
    });
    store.setProviderCheck(p.id, checkOnly(result));
    // A failed test keeps the last list; the key may only be down briefly.
    if (result.models) store.setProviderModels(p.id, result.models);
    return checkOnly(result);
  });

  app.put("/api/providers/:id/key", async (req) => {
    const p = providerOr404((req.params as { id: string }).id);
    const key = z
      .object({ key: z.string().min(8).max(500) })
      .parse(req.body)
      .key.trim();
    const result = await check({ kind: p.kind, key, baseUrl: p.baseUrl });
    if (!result.ok)
      throw new HttpError(
        400,
        `The new key did not work, so the old one stays: ${result.detail}`,
      );
    store.replaceProviderKey(p.id, sealer.seal(key), key.slice(-4));
    store.setProviderCheck(p.id, checkOnly(result));
    store.setProviderModels(p.id, result.models ?? []);
    return store.providers().find((x) => x.id === p.id);
  });

  app.delete("/api/providers/:id", async (req) => {
    const p = providerOr404((req.params as { id: string }).id);
    const using = store
      .repos()
      .filter(
        (r) =>
          r.providerId === p.id || r.options?.fallback?.providerId === p.id,
      );
    if (using.length)
      throw new HttpError(
        409,
        `Move ${using.map((r) => r.name).join(", ")} to another key first`,
      );
    store.removeProvider(p.id);
    return { ok: true };
  });

  // ---------- connections ----------

  // GitHub App manifest flow: the portal posts the manifest to GitHub, GitHub
  // sends the person back here with a code, and the code becomes the app.
  app.post("/api/github/manifest", async (req) => {
    const body = z
      .object({
        name: z.string().min(3).max(34).optional(),
        organization: z.string().max(100).optional(),
      })
      .parse(req.body ?? {});
    if (
      body.organization !== undefined &&
      !/^[a-z\d][a-z\d-]{0,38}$/i.test(body.organization)
    )
      throw new HttpError(
        400,
        "Enter the organization's name as it appears in its GitHub address, such as my-org.",
      );
    // Setups started but never finished expire after an hour.
    for (const m of store.metaWithPrefix("manifest:")) {
      const at = Number((JSON.parse(m.value || "{}") as { at?: number }).at);
      if (!(Date.now() - at < 60 * 60_000)) store.deleteMeta(m.key);
    }
    const state = randomBytes(16).toString("base64url");
    const connectionId = randomUUID();
    store.setMeta(
      `manifest:${state}`,
      JSON.stringify({ connectionId, at: Date.now() }),
    );
    // GitHub sends the browser back to the address it is using now. Only the
    // webhook, which GitHub itself calls, needs the public URL.
    const manifest = githubManifest(
      originOf(req),
      body.name ?? `DiffBadger ${randomBytes(2).toString("hex")}`,
      { webhooks: config.webhooks },
    );
    if (manifest.hook_attributes)
      manifest.hook_attributes.url = service.githubHookUrl(connectionId);
    return {
      action: manifestFormUrl(config.githubWebUrl, state, body.organization),
      manifest: JSON.stringify(manifest),
    };
  });

  app.get("/api/github/manifest/callback", async (req, reply) => {
    const q = z
      .object({
        code: z.string().min(1).max(200),
        state: z.string().min(1).max(100),
      })
      .parse(req.query);
    const pending = store.getMeta(`manifest:${q.state}`);
    if (!pending)
      throw new HttpError(
        400,
        "This GitHub App setup link expired. Start again from DiffBadger.",
      );
    store.deleteMeta(`manifest:${q.state}`);
    const { connectionId, at } = JSON.parse(pending) as {
      connectionId: string;
      at: number;
    };
    if (Date.now() - at > 60 * 60_000)
      throw new HttpError(
        400,
        "This GitHub App setup link expired. Start again from DiffBadger.",
      );
    const app_ = await convertManifest(q.code, config.githubApiUrl);
    const cfg: ConnectionConfig = {
      kind: "github",
      appId: app_.appId,
      slug: app_.slug,
      privateKey: app_.privateKey,
      webhookSecret: app_.webhookSecret,
      owner: app_.owner,
    };
    store.addConnection({
      id: connectionId,
      host: "GitHub",
      name: app_.slug,
      url: app_.htmlUrl,
      configSealed: sealer.seal(JSON.stringify(cfg)),
    });
    return reply.redirect(installUrl(config.githubWebUrl, app_.slug));
  });

  // GitHub returns here after the app is installed on an account.
  app.get("/api/github/installed", async (_req, reply) =>
    reply.redirect("/#Repositories/add"),
  );

  // An existing GitHub App, entered by hand.
  app.post("/api/github/app", async (req) => {
    const body = z
      .object({
        appId: z.string().regex(/^\d+$/),
        slug: z.string().min(1).max(100),
        privateKey: z.string().min(100).max(10_000),
        // Not needed when polling: the app then has no webhook.
        webhookSecret: config.webhooks
          ? z.string().min(8).max(200)
          : z.string().max(200).default(""),
      })
      .parse(req.body);
    const connectionId = randomUUID();
    const client = createGitHubClient({
      connectionId,
      appId: body.appId,
      slug: body.slug,
      privateKey: body.privateKey,
      apiUrl: config.githubApiUrl,
    });
    await client.listRepos();
    const cfg: ConnectionConfig = { kind: "github", ...body };
    store.addConnection({
      id: connectionId,
      host: "GitHub",
      name: body.slug,
      url: `${config.githubWebUrl}/apps/${body.slug}`,
      configSealed: sealer.seal(JSON.stringify(cfg)),
    });
    return {
      id: connectionId,
      hookUrl: config.webhooks ? service.githubHookUrl(connectionId) : null,
    };
  });

  // An Azure DevOps credential from the portal: a PAT, or a service principal
  // with an optional secret expiry date. A bare `pat` field is still accepted
  // from API clients written before service principals.
  const azureCredentialSchema = z.preprocess(
    (raw) =>
      raw && typeof raw === "object" && "pat" in raw && !("credential" in raw)
        ? {
            ...raw,
            credential: { kind: "pat", pat: (raw as { pat: unknown }).pat },
          }
        : raw,
    z.object({
      credential: z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("pat"),
          pat: z.string().trim().min(20).max(500),
        }),
        z.object({
          kind: z.literal("servicePrincipal"),
          tenantId: z
            .string()
            .trim()
            .refine(isTenantId, "must be a directory ID or domain"),
          clientId: z
            .string()
            .trim()
            .refine(isClientId, "must be an application (client) ID"),
          clientSecret: z.string().trim().min(8).max(500),
          secretExpiresOn: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
            .nullish(),
        }),
      ]),
    }),
  );

  // Signs in with the credential and lists the organization's repositories,
  // so a wrong secret or missing permission shows before anything is saved.
  async function checkAzureCredential(
    orgUrl: string,
    input: z.infer<typeof azureCredentialSchema>["credential"],
  ) {
    const credential: AzureCredential =
      input.kind === "pat"
        ? { kind: "pat", pat: input.pat }
        : {
            kind: "servicePrincipal",
            tenantId: input.tenantId,
            clientId: input.clientId,
            clientSecret: input.clientSecret,
          };
    const repos = await createAzureClient({
      connectionId: "check",
      orgUrl,
      credential,
      loginUrl: config.azureLoginUrl,
    }).listRepos();
    return {
      credential,
      repos,
      columns: {
        credential: credential.kind,
        secretExpiresOn:
          input.kind === "servicePrincipal"
            ? (input.secretExpiresOn ?? undefined)
            : undefined,
      },
    };
  }

  app.post("/api/azure", async (req) => {
    const body = z
      .object({ orgUrl: z.string().url().max(300) })
      .and(azureCredentialSchema)
      .parse(req.body);
    const orgUrl = body.orgUrl.replace(/\/+$/, "");
    const { credential, columns } = await checkAzureCredential(
      orgUrl,
      body.credential,
    );
    const cfg: ConnectionConfig = { kind: "azure", orgUrl, credential };
    const id = store.addConnection({
      host: "Azure DevOps",
      name: orgUrl.split("/").pop() ?? orgUrl,
      url: orgUrl,
      configSealed: sealer.seal(JSON.stringify(cfg)),
      ...columns,
    });
    return { id };
  });

  // Replaces an Azure DevOps connection's PAT or service principal, or
  // switches between them, keeping its repositories. The new credential must
  // see every repository already added from this connection.
  app.put("/api/azure/:id/credential", async (req) => {
    const id = (req.params as { id: string }).id;
    const existing = store.connection(id);
    if (!existing || existing.host !== "Azure DevOps")
      throw new HttpError(404, "No such Azure DevOps connection");
    const body = azureCredentialSchema.parse(req.body);
    const orgUrl = existing.url;
    const { credential, repos, columns } = await checkAzureCredential(
      orgUrl,
      body.credential,
    );
    const visible = new Set(repos.map((r) => r.externalId));
    const missing = store
      .repos()
      .filter((r) => r.connectionId === id && !visible.has(r.externalId));
    if (missing.length)
      throw new HttpError(
        400,
        `The new credential cannot see ${missing.map((r) => r.name).join(", ")}`,
      );
    const cfg: ConnectionConfig = { kind: "azure", orgUrl, credential };
    store.replaceConnectionCredential(id, {
      configSealed: sealer.seal(JSON.stringify(cfg)),
      ...columns,
    });
    service.forget(id);
    return { ok: true };
  });

  app.delete("/api/connections/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const using = store.repos().filter((r) => r.connectionId === id);
    if (using.length)
      throw new HttpError(
        409,
        `Remove ${using.map((r) => r.name).join(", ")} first`,
      );
    store.removeConnection(id);
    service.forget(id);
    return { ok: true };
  });

  app.get("/api/available-repos", async () => {
    const added = new Set(
      store.repos().map((r) => `${r.connectionId}:${r.externalId}`),
    );
    const repos: AvailableRepo[] = [];
    const errors: { connectionId: string; error: string }[] = [];
    for (const c of store.connections()) {
      try {
        for (const r of await service.clientFor(c.id).listRepos())
          repos.push({
            connectionId: c.id,
            externalId: r.externalId,
            name: r.name,
            defaultBranch: r.defaultBranch,
            added: added.has(`${c.id}:${r.externalId}`),
          });
      } catch (e) {
        errors.push({ connectionId: c.id, error: errorText(e) });
      }
    }
    return { repos, errors };
  });

  // The skip lists the picked repositories would start with if added now, for
  // the last step of the add wizard. One request for every pick, and one
  // repository listing per connection however many are picked. Results are
  // keyed "<connectionId>:<externalId>"; a repository that cannot be read
  // gets an error instead.
  app.post("/api/available-repos/defaults", async (req) => {
    const body = z
      .object({
        repos: z
          .array(z.object({ connectionId: z.string(), externalId: z.string() }))
          .min(1)
          .max(100),
      })
      .parse(req.body);
    type Starting = Awaited<ReturnType<typeof inspectRepo>>["skips"] & {
      settingsFile: boolean;
    };
    const out: Record<string, Starting | { error: string }> = {};
    const byConnection = new Map<string, string[]>();
    for (const r of body.repos)
      byConnection.set(r.connectionId, [
        ...(byConnection.get(r.connectionId) ?? []),
        r.externalId,
      ]);
    for (const [connectionId, ids] of byConnection) {
      const key = (id: string) => `${connectionId}:${id}`;
      let client: ReturnType<typeof service.clientFor>;
      let refs: RepoRef[];
      try {
        if (!store.connection(connectionId))
          throw new HttpError(404, "That connection was removed");
        client = service.clientFor(connectionId);
        refs = await client.listRepos();
      } catch (e) {
        for (const id of ids) out[key(id)] = { error: errorText(e) };
        continue;
      }
      // Four at a time, to stay well inside the hosts' rate limits.
      const todo = [...new Set(ids)];
      await Promise.all(
        Array.from({ length: Math.min(4, todo.length) }, async () => {
          for (let id = todo.shift(); id !== undefined; id = todo.shift()) {
            const ref = refs.find((r) => r.externalId === id);
            if (!ref) {
              out[key(id)] = {
                error: "DiffBadger can no longer see that repository",
              };
              continue;
            }
            const found = await inspectRepo(client, ref);
            out[key(id)] = { ...found.skips, settingsFile: found.settingsFile };
          }
        }),
      );
    }
    return out;
  });

  // ---------- repositories ----------

  // A repository as the portal sees it: with the settings in effect, which
  // come from its settings file while that is valid.
  const present = (repo: NonNullable<ReturnType<Store["repo"]>>) => {
    const { extra: _extra, ...out } = service.effective(repo);
    return out;
  };

  const repoOr404 = (id: string) => {
    const r = store.repo(id);
    if (!r) throw new HttpError(404, "That repository was removed");
    return r;
  };

  function webUrl(connectionId: string, ref: RepoRef) {
    const cfg = service.connectionConfig(connectionId);
    if (cfg.kind === "github") return `${config.githubWebUrl}/${ref.name}`;
    const [, project, name] = ref.name.split("/");
    return `${cfg.orgUrl}/${encodeURIComponent(project)}/_git/${encodeURIComponent(name)}`;
  }

  app.post("/api/repos", async (req) => {
    const body = z
      .object({
        connectionId: z.string(),
        externalId: z.string(),
        providerId: z.string().optional(),
        model: z.string().max(200).optional(),
        copyFrom: z.string().optional(),
        shadow: z.boolean().optional(),
      })
      .parse(req.body);
    const conn = store.connection(body.connectionId);
    if (!conn) throw new HttpError(404, "That connection was removed");
    if (store.repoByExternal(conn.id, body.externalId))
      throw new HttpError(409, "That repository is already added");
    const client = service.clientFor(conn.id);
    const ref = (await client.listRepos()).find(
      (r) => r.externalId === body.externalId,
    );
    if (!ref)
      throw new HttpError(404, "DiffBadger can no longer see that repository");
    const source = body.copyFrom ? repoOr404(body.copyFrom) : null;
    const providerId = source?.providerId ?? body.providerId ?? "";
    const model = source?.model ?? body.model ?? "";
    if (!store.provider(providerId) || !model)
      throw new HttpError(400, "Pick an API key and a model");
    const secret = randomBytes(24).toString("base64url");
    const id = store.addRepo({
      host: conn.host,
      connectionId: conn.id,
      externalId: ref.externalId,
      options: { shadow: body.shadow ?? false },
      name: ref.name,
      url: webUrl(conn.id, ref),
      extra: ref.extra,
      enabled: true,
      providerId,
      model,
      instructionsPath: source?.instructionsPath ?? DEFAULT_INSTRUCTIONS_PATH,
      contextPaths: source?.contextPaths ?? DEFAULT_CONTEXT_PATHS,
      nestedContext: source?.nestedContext ?? true,
      defaultBranch: ref.defaultBranch,
      // A copy keeps the source's settings as they are. Otherwise the skip
      // lists start with only the common entries this repository has.
      settings: source
        ? structuredClone(service.effective(source).settings)
        : {
            ...defaultSettings(),
            ...(await inspectRepo(client, ref)).skips,
          },
      hook: { status: "unknown" },
      hookSecretSealed: sealer.seal(secret),
    });
    // Before any await, so a sweep running meanwhile cannot queue the
    // backlog as new pull requests.
    if (config.webhooks)
      store.setMeta(baselinePendingKey(id), new Date().toISOString());
    const repo = store.repo(id)!;
    try {
      if (config.webhooks)
        await client.ensureHook(ref, service.hookUrl(repo), secret);
    } catch (e) {
      store.updateRepo(id, {
        hook: {
          status: "failing",
          lastAt: new Date().toISOString(),
          detail: `Could not set up the webhook: ${errorText(e)}`,
        },
      });
    }
    // A failed baseline is taken again by the next sweep, before anything
    // open is queued as new.
    await service.baseline(id).catch(() => {});
    // A settings file already in the repository takes over from the start.
    await service.readSettingsFile(store.repo(id)!, true).catch(() => {});
    return present(store.repo(id)!);
  });

  app.patch("/api/repos/:id", async (req) => {
    const repo = repoOr404((req.params as { id: string }).id);
    const change = repoPatch.parse(req.body);
    if (change.options) change.options = { ...repo.options, ...change.options };
    const fallback = change.options?.fallback;
    if (fallback && !store.provider(fallback.providerId))
      throw new HttpError(400, "That fallback key was removed");
    if (change.providerId !== undefined && !store.provider(change.providerId))
      throw new HttpError(400, "That API key was removed");
    if (
      change.settings &&
      service.effective(repo).settingsFile?.status === "ok"
    )
      throw new HttpError(
        409,
        `This repository's settings come from ${SETTINGS_FILE}. Change them in the file.`,
      );
    store.updateRepo(repo.id, change as Parameters<Store["updateRepo"]>[1]);
    return present(store.repo(repo.id)!);
  });

  // Read the settings file again now, for Check again in the portal.
  app.post("/api/repos/:id/settings-file/check", async (req) => {
    const repo = repoOr404((req.params as { id: string }).id);
    await service.readSettingsFile(repo, true);
    return present(store.repo(repo.id) ?? repo);
  });

  // The settings in effect, written as a settings file to commit.
  app.get("/api/repos/:id/settings-file/export", async (req) => {
    const repo = repoOr404((req.params as { id: string }).id);
    return {
      path: SETTINGS_FILE,
      text: settingsYaml(service.effective(repo).settings),
    };
  });

  app.delete("/api/repos/:id", async (req) => {
    const repo = repoOr404((req.params as { id: string }).id);
    try {
      await service
        .clientFor(repo.connectionId)
        .removeHook(service.refFor(repo));
    } catch {
      // The host may already be gone; removing the repository still works.
    }
    // Let a running check finish first; it stops writing once the row is gone.
    await service.idle(repo.id);
    store.removeRepo(repo.id);
    return { ok: true };
  });

  // Context and instructions files at the default branch, for the Reviewer tab.
  app.get("/api/repos/:id/files", async (req) => {
    const repo = repoOr404((req.params as { id: string }).id);
    return service.readSources(repo, repo.defaultBranch, null, true);
  });

  app.get(
    "/api/repos/:id/suggestions/:kind",
    async (req): Promise<Suggestion[]> => {
      const { id, kind } = req.params as { id: string; kind: string };
      const repo = repoOr404(id);
      const client = service.clientFor(repo.connectionId);
      const ref = service.refFor(repo);
      const plural = (n: number, word: string, many = word + "s") =>
        `${n} ${n === 1 ? word : many}`;
      if (kind === "branches") {
        const branches = await client.listBranches(ref);
        const families = new Map<string, number>();
        for (const b of branches)
          if (b.includes("/"))
            families.set(
              b.split("/")[0] + "/*",
              (families.get(b.split("/")[0] + "/*") ?? 0) + 1,
            );
        return [
          ...branches.map((value) => ({
            value,
            detail: value === repo.defaultBranch ? "default branch" : undefined,
          })),
          ...[...families].map(([value, n]) => ({
            value,
            detail: `pattern · matches ${plural(n, "branch", "branches")}`,
          })),
        ];
      }
      if (kind === "bots") {
        const authors = await client.recentAuthors(ref);
        return authors
          .filter((a) => a.bot)
          .map((a) => ({
            value: a.name,
            detail: `opened ${plural(a.prs, "pull request")} in 30 days`,
          }));
      }
      if (kind === "ignore-defaults")
        return presentIgnores(
          await client.listFiles(ref, repo.defaultBranch),
        ).map((value) => ({ value }));
      if (kind === "labels")
        return (await client.listLabels(ref)).map((l) => ({
          value: l.name,
          color: l.color,
          detail: l.description || undefined,
        }));
      if (kind === "paths")
        return [
          ...(await client.listFolders(ref)).map((f) => ({
            value: f.path + "/**",
            detail: `folder · ${plural(f.files, "file")}`,
          })),
          { value: "**/*.snap", detail: "test snapshots" },
          { value: "**/*.min.js", detail: "minified files" },
          { value: "**/*.map", detail: "source maps" },
          { value: "*.svg", detail: "vector images" },
        ];
      throw new HttpError(404, "Unknown suggestion list");
    },
  );

  app.get("/api/repos/:id/pulls", async (req): Promise<OpenPr[]> => {
    const repo = repoOr404((req.params as { id: string }).id);
    const pulls = await service
      .clientFor(repo.connectionId)
      .listOpenPulls(service.refFor(repo));
    return pulls.map((p) => ({
      pr: p.number,
      title: p.title,
      author: p.author,
      branch: p.targetBranch,
      draft: p.draft || undefined,
    }));
  });

  app.post("/api/repos/:id/reviews", async (req) => {
    const repo = repoOr404((req.params as { id: string }).id);
    const { pr, shadow } = z
      .object({
        pr: z.number().int().positive(),
        shadow: z.boolean().optional(),
      })
      .parse(req.body);
    if (shadow !== undefined && shadow !== !!repo.options?.shadow)
      throw new HttpError(
        409,
        "Publication settings changed. Refresh before starting a review.",
      );
    if (!store.provider(repo.providerId))
      throw new HttpError(400, "Pick an API key for this repository first");
    const eventId = store.addEvent({
      repoId: repo.id,
      pr,
      event: "Review now from DiffBadger",
      outcome: "queued",
      detail: "Queued",
    });
    const jobId = store.enqueue(repo.id, pr, "manual", 0, eventId);
    void service.tick();
    return { jobId };
  });

  // What happened to one pull request and what an automatic trigger would do
  // with it now. By a pasted link, or by number from a repository's Activity.
  app.post("/api/pulls/check", async (req) => {
    const body = z
      .union([
        z.object({ url: z.string().trim().min(1).max(2000) }).strict(),
        z
          .object({
            repoId: z.string().min(1),
            pr: z.number().int().positive().max(2_147_483_647),
          })
          .strict(),
      ])
      .parse(req.body);
    const target =
      "url" in body
        ? findPull(body.url, store.repos())
        : { repo: repoOr404(body.repoId), pr: body.pr };
    return service.checkPull(target.repo.id, target.pr);
  });

  // The comments a review posted, as the host shows them. Reviews from before
  // DiffBadger kept them have none.
  app.get("/api/reviews/:id/posted", async (req) => {
    const review = store.review((req.params as { id: string }).id);
    if (!review) throw new HttpError(404, "Unknown review");
    return { posted: review.posted ?? null };
  });

  app.get("/api/jobs/:id", async (req) => {
    const job = store.job((req.params as { id: string }).id);
    if (!job) throw new HttpError(404, "Unknown job");
    return { status: job.status, reviewId: job.reviewId, error: job.error };
  });

  // Reconnect: make sure the hook exists (re-enabling it on Azure DevOps),
  // send a test delivery and refresh the health shown in the header.
  app.post("/api/repos/:id/hook/test", async (req) => {
    const repo = repoOr404((req.params as { id: string }).id);
    // Polling mode has no hook to test; check the host for changes instead.
    if (!config.webhooks) {
      const result = await service.checkNow(repo.id);
      const fresh = store.repo(repo.id);
      if (!fresh) throw new HttpError(404, "The repository was removed");
      return { ...result, repo: present(fresh) };
    }
    const client = service.clientFor(repo.connectionId);
    const ref = service.refFor(repo);
    await client.ensureHook(
      ref,
      service.hookUrl(repo),
      sealer.open(store.repoHookSecret(repo.id)),
    );
    const result = await client.testHook(ref);
    await service.refreshHook(store.repo(repo.id)!).catch(() => {});
    if (result.ok)
      store.updateRepo(repo.id, {
        hook: { status: "ok", lastAt: new Date().toISOString() },
      });
    const fresh = store.repo(repo.id);
    if (!fresh) throw new HttpError(404, "The repository was removed");
    return { ...result, repo: present(fresh) };
  });

  // ---------- webhooks ----------

  // A failed event forgets its delivery ID, so the host's own redelivery is
  // acted on instead of dropped as a duplicate.
  async function handleDelivery(event: HostEvent, delivery?: string) {
    try {
      await service.handleEvent(event);
    } catch (e) {
      if (delivery) store.forgetDelivery(delivery);
      app.log.warn({ err: errorText(e) }, "webhook");
    }
  }

  // In polling mode nothing calls in, so the webhook routes do not exist.
  if (config.webhooks)
    await app.register(async (hooks) => {
      // Signatures cover the exact bytes, so no body is parsed here, JSON included.
      hooks.removeAllContentTypeParsers();
      hooks.addContentTypeParser(
        "*",
        { parseAs: "buffer" },
        (_req, body, done) => done(null, body),
      );
      hooks.post("/hooks/github/:connectionId", async (req, reply) => {
        const { connectionId } = req.params as { connectionId: string };
        const conn = store.connection(connectionId);
        if (!conn || conn.host !== "GitHub") return reply.code(404).send();
        const cfg = service.connectionConfig(connectionId);
        // A connection made in polling mode has no webhook secret; an empty
        // HMAC key would let anyone sign events, so it takes no deliveries.
        if (cfg.kind !== "github" || !cfg.webhookSecret)
          return reply.code(404).send();
        let event;
        try {
          event = parseGitHubWebhook(
            req.headers,
            req.body as Buffer,
            cfg.webhookSecret,
            connectionId,
          );
        } catch {
          return reply.code(401).send({ error: "Bad signature" });
        }
        // A redelivery (Test delivery, or one sent again from GitHub) keeps
        // its delivery ID; acting on it again could run a second paid review.
        const delivery = event?.deliveryId ?? header(req, "x-github-delivery");
        if (event && delivery && !store.firstDelivery(delivery))
          return reply.code(202).send({ ok: true, duplicate: true });
        if (event) await handleDelivery(event, delivery);
        return reply.code(202).send({ ok: true });
      });
      hooks.post("/hooks/azure/:repoId", async (req, reply) => {
        const repo = store.repo((req.params as { repoId: string }).repoId);
        if (!repo || repo.host !== "Azure DevOps")
          return reply.code(404).send();
        let event;
        try {
          event = parseAzureWebhook(
            req.headers,
            req.body as Buffer,
            sealer.open(store.repoHookSecret(repo.id)),
            repo.connectionId,
          );
        } catch {
          return reply.code(401).send({ error: "Bad credentials" });
        }
        // Each repository has its own hook secret; it speaks only for that one.
        if (
          event &&
          "repoExternalId" in event &&
          event.repoExternalId !== repo.externalId
        )
          return reply.code(403).send({ error: "Wrong repository" });
        // Azure DevOps retries a notification with the same ID.
        if (event?.deliveryId && !store.firstDelivery(event.deliveryId))
          return reply.code(202).send({ ok: true, duplicate: true });
        if (event) await handleDelivery(event, event.deliveryId);
        return reply.code(202).send({ ok: true });
      });
    });

  app.get("/healthz", async () => ({ ok: true }));

  // ---------- portal ----------

  if (config.portalDir && existsSync(config.portalDir)) {
    await app.register(fastifyStatic, {
      root: config.portalDir,
      index: ["index.html"],
    });
    app.setNotFoundHandler((req, reply) =>
      req.method === "GET" &&
      !req.url.startsWith("/api/") &&
      !req.url.startsWith("/hooks/")
        ? reply.sendFile("index.html")
        : reply.code(404).send({ error: "Not found" }),
    );
  }

  return app;
}
