import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  checkPassword,
  hashPassword,
  loadKey,
  sealer,
} from "../src/server/secrets.ts";

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "diffbadger-secrets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("sealing the same key twice gives different ciphertexts", () => {
  const seal = sealer(randomBytes(32));
  const a = seal.seal("sk-test-openai-0002");
  const b = seal.seal("sk-test-openai-0002");
  assert.notEqual(a, b);
  assert.match(a, /^v1\./);
  assert.equal(seal.open(a), seal.open(b));
  const [v, iv, , body] = a.split(".");
  assert.throws(() =>
    seal.open([v, iv, Buffer.alloc(16).toString("base64url"), body].join(".")),
  );
  assert.throws(() => sealer(randomBytes(32)).open(a), "another key fails");
});

test("passwords are salted and checked against their hash", async () => {
  const stored = await hashPassword("correct horse battery");
  assert.match(stored, /^scrypt\.32768\./);
  assert.notEqual(stored, await hashPassword("correct horse battery"));
  assert.equal(await checkPassword("correct horse battery", stored), true);
  assert.equal(await checkPassword("wrong horse battery", stored), false);
  assert.equal(await checkPassword("anything", "bcrypt.10.x.y"), false);
  assert.equal(
    await checkPassword("anything", stored.replace(".32768.", ".1024.")),
    false,
  );
});

test("a key file is created once, readable only by its owner", (t) => {
  const dir = folder(t);
  const key = loadKey(dir, {});
  assert.equal(key.length, 32);
  assert.equal(statSync(join(dir, "secret.key")).mode & 0o777, 0o600);
  assert.deepEqual(loadKey(dir, {}), key, "the same key on the next start");
});

test("a key of the wrong length is refused", (t) => {
  const dir = folder(t);
  assert.throws(
    () =>
      loadKey(dir, {
        DIFFBADGER_SECRET_KEY: randomBytes(16).toString("base64"),
      }),
    /must be 32 bytes/,
  );
  writeFileSync(join(dir, "secret.key"), randomBytes(31).toString("base64"));
  assert.throws(() => loadKey(dir, {}), /must hold 32 base64 bytes/);
  const fromEnv = randomBytes(32);
  assert.deepEqual(
    loadKey(dir, { DIFFBADGER_SECRET_KEY: fromEnv.toString("base64") }),
    fromEnv,
    "the environment wins over the file",
  );
});

test("derived secrets are stable per key and label", () => {
  const key = randomBytes(32);
  const a = sealer(key).derive("azure-marker:one");
  assert.equal(sealer(key).derive("azure-marker:one"), a);
  assert.notEqual(sealer(key).derive("azure-marker:two"), a);
  assert.notEqual(sealer(randomBytes(32)).derive("azure-marker:one"), a);
});

test("a sealed value with a shortened integrity tag is refused", () => {
  const seal = sealer(randomBytes(32));
  const parts = seal.seal("sk-test-openai-0002").split(".");
  parts[2] = Buffer.from(parts[2], "base64url")
    .subarray(0, 4)
    .toString("base64url");
  assert.throws(() => seal.open(parts.join(".")));
});
