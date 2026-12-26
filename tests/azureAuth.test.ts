import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createAzureClient } from "../src/server/hosts/azure.ts";
import {
  createAzureAuth,
  isClientId,
  isTenantId,
} from "../src/server/hosts/azureAuth.ts";
import { HostError } from "../src/server/hosts/shared.ts";
import { readConnectionConfig } from "../src/server/service.ts";
import { startFakeAzure, type FakeAzureOptions } from "./fakes/azure.ts";

const lines = (count: number) =>
  Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

async function setup(t: TestContext, options: FakeAzureOptions = {}) {
  const fake = await startFakeAzure(options);
  t.after(() => fake.close());
  const seeded = fake.createRepo({
    project: "Platform",
    name: "api",
    files: { "src/app.ts": lines(20) },
  });
  const sp = fake.servicePrincipal;
  const spClient = (clientSecret = sp.clientSecret, markerKey?: string) =>
    createAzureClient({
      connectionId: "conn-1",
      orgUrl: fake.orgUrl,
      loginUrl: fake.loginUrl,
      credential: {
        kind: "servicePrincipal",
        tenantId: sp.tenantId,
        clientId: sp.clientId,
        clientSecret,
      },
      markerKey,
    });
  return { fake, sp, seeded, spClient };
}

async function rejectsWith(
  promise: Promise<unknown>,
  status: number,
  message: string | RegExp,
  secret?: string,
) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof HostError, String(error));
    assert.equal(error.status, status);
    if (typeof message === "string") assert.equal(error.message, message);
    else assert.match(error.message, message);
    if (secret) assert.ok(!error.message.includes(secret));
    return true;
  });
}

test("a service principal signs in once and reuses the token across requests", async (t) => {
  const { sp, seeded, spClient } = await setup(t);
  const client = spClient();
  const repos = await client.listRepos();
  assert.deepEqual(
    repos.map((r) => r.externalId),
    [seeded.id],
  );
  await Promise.all([
    client.listRepos(),
    client.listRepos(),
    client.listRepos(),
  ]);
  assert.equal(sp.signIns, 1);
});

test("concurrent first requests share one sign-in", async (t) => {
  const { sp, spClient } = await setup(t);
  const client = spClient();
  await Promise.all(Array.from({ length: 5 }, () => client.listRepos()));
  assert.equal(sp.signIns, 1);
});

test("a revoked token is replaced once and the request succeeds", async (t) => {
  const { sp, spClient } = await setup(t);
  const client = spClient();
  await client.listRepos();
  sp.revokeTokens();
  await client.listRepos();
  assert.equal(sp.signIns, 2);
});

test("a token is renewed five minutes before it expires", async (t) => {
  const { fake, sp } = await setup(t);
  let clock = 1_000_000;
  const auth = createAzureAuth(
    {
      kind: "servicePrincipal",
      tenantId: sp.tenantId,
      clientId: sp.clientId,
      clientSecret: sp.clientSecret,
    },
    { loginUrl: fake.loginUrl, now: () => clock },
  );
  const first = await auth.header();
  assert.match(first, /^Bearer fake-token-/);
  clock += 54 * 60_000; // 54 minutes into a 60 minute token
  assert.equal(await auth.header(), first);
  clock += 2 * 60_000; // 56 minutes: inside the five minute margin
  const second = await auth.header();
  assert.notEqual(second, first);
  assert.equal(sp.signIns, 2);
});

test("sign-in failures name the problem and never echo the secret", async (t) => {
  const { fake, sp, spClient } = await setup(t);
  const wrong = "wrong-secret-value-123";
  await rejectsWith(
    spClient(wrong).listRepos(),
    401,
    "Microsoft sign-in rejected the client secret",
    wrong,
  );

  const unknownClient = createAzureClient({
    connectionId: "c",
    orgUrl: fake.orgUrl,
    loginUrl: fake.loginUrl,
    credential: {
      kind: "servicePrincipal",
      tenantId: sp.tenantId,
      clientId: "00000000-0000-4000-8000-000000000000",
      clientSecret: sp.clientSecret,
    },
  });
  await rejectsWith(
    unknownClient.listRepos(),
    401,
    "No application with that client ID exists in the tenant",
    sp.clientSecret,
  );

  const unknownTenant = createAzureClient({
    connectionId: "c",
    orgUrl: fake.orgUrl,
    loginUrl: fake.loginUrl,
    credential: {
      kind: "servicePrincipal",
      tenantId: "contoso.onmicrosoft.com",
      clientId: sp.clientId,
      clientSecret: sp.clientSecret,
    },
  });
  await rejectsWith(
    unknownTenant.listRepos(),
    401,
    "Microsoft sign-in does not know that tenant",
  );

  sp.expireSecret();
  await rejectsWith(
    spClient().listRepos(),
    401,
    "The service principal's client secret has expired",
  );
  assert.equal(sp.signIns, 0);
});

test("a service principal outside the organization is told so after one retry", async (t) => {
  const { sp, spClient } = await setup(t);
  sp.setInOrganization(false);
  await rejectsWith(
    spClient().listRepos(),
    401,
    "Azure DevOps rejected the service principal; check that it was added to the organization",
  );
  assert.equal(sp.signIns, 2, "signed in again once before giving up");
});

test("an unreachable sign-in address is a 502", async () => {
  const auth = createAzureAuth(
    {
      kind: "servicePrincipal",
      tenantId: "contoso.onmicrosoft.com",
      clientId: "00000000-0000-4000-8000-000000000000",
      clientSecret: "secret-value",
    },
    { loginUrl: "http://127.0.0.1:1" },
  );
  await rejectsWith(auth.header(), 502, "Could not reach Microsoft sign-in");
});

test("throttling and outages at sign-in stay temporary failures", async (t) => {
  const statuses = [429, 503];
  const server = createServer((_req, res) => {
    res.writeHead(statuses.shift() ?? 500, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify({ error: "temporarily_unavailable" }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const auth = createAzureAuth(
    {
      kind: "servicePrincipal",
      tenantId: "00000000-0000-0000-0000-000000000001",
      clientId: "00000000-0000-0000-0000-000000000002",
      clientSecret: "example-only-secret",
    },
    { loginUrl: `http://127.0.0.1:${port}` },
  );
  await rejectsWith(auth.header(), 429, /rate limiting/);
  await rejectsWith(auth.header(), 502, /unavailable \(503\)/);
});

test("a PAT needs no sign-in and has nothing to renew", async () => {
  const auth = createAzureAuth({ kind: "pat", pat: "abc" });
  assert.equal(
    await auth.header(),
    "Basic " + Buffer.from(":abc").toString("base64"),
  );
  assert.equal(auth.renew(), false);
});

test("comments post as the service principal, and switching from a PAT keeps one finding", async (t) => {
  const { fake, sp, seeded, spClient } = await setup(t);
  const pr = await fake.openPull({
    repo: seeded.id,
    title: "Edit",
    sourceBranch: "edit",
    files: { "src/app.ts": lines(20).replace("line 10\n", "line ten\n") },
  });
  const markerKey = "stable-marker-secret";
  const patClient = createAzureClient({
    connectionId: "conn-1",
    orgUrl: fake.orgUrl,
    credential: { kind: "pat", pat: fake.pat },
    markerKey,
  });
  const repo = (await patClient.listRepos())[0];
  const pull = await patClient.getPull(repo, pr);
  const inline = [{ key: "k1", path: "src/app.ts", line: 10, body: "Check" }];
  const first = await patClient.publish(
    repo,
    pull,
    { summary: "First", inline },
    { inlineKeys: [] },
  );

  const client = spClient(undefined, markerKey);
  const second = await client.publish(
    repo,
    pull,
    { summary: "Second", inline },
    { inlineKeys: [] },
  );
  const threads = fake.threads(pr);
  // The PAT owner's summary cannot be edited by the principal, so a new one
  // is posted; the finding is recognised by its marker and not repeated.
  assert.notEqual(second.summaryThreadId, first.summaryThreadId);
  assert.deepEqual(second.inlineKeys, ["k1"]);
  assert.equal(threads.length, 3);
  assert.equal(
    threads[2].comments[0].author.uniqueName,
    sp.identity.uniqueName,
  );

  // From then on the principal edits its own summary.
  const third = await client.publish(
    repo,
    pull,
    { summary: "Third", inline },
    { ...second, inlineKeys: [] },
  );
  assert.equal(third.summaryThreadId, second.summaryThreadId);
  assert.equal(fake.threads(pr).length, 3);
  assert.ok(fake.threads(pr)[2].comments[0].content.startsWith("Third"));
});

test("connections saved with a bare PAT read as a PAT credential", () => {
  assert.deepEqual(
    readConnectionConfig(
      JSON.stringify({
        kind: "azure",
        orgUrl: "https://dev.azure.com/x",
        pat: "p",
      }),
    ),
    {
      kind: "azure",
      orgUrl: "https://dev.azure.com/x",
      credential: { kind: "pat", pat: "p" },
    },
  );
  const sp = {
    kind: "azure",
    orgUrl: "https://dev.azure.com/x",
    credential: {
      kind: "servicePrincipal",
      tenantId: "t",
      clientId: "c",
      clientSecret: "s",
    },
  };
  assert.deepEqual(readConnectionConfig(JSON.stringify(sp)), sp);
});

test("tenant and client IDs are checked before sign-in", () => {
  assert.ok(isTenantId("72f988bf-86f1-41af-91ab-2d7cd011db47"));
  assert.ok(isTenantId("contoso.onmicrosoft.com"));
  assert.ok(!isTenantId("contoso"));
  assert.ok(!isTenantId("../evil"));
  assert.ok(isClientId("00000000-0000-4000-8000-000000000000"));
  assert.ok(!isClientId("not-a-guid"));
});
