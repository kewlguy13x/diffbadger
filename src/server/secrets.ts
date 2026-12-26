// Encryption for secrets stored in the database (API keys, GitHub App keys,
// Azure DevOps tokens). The key comes from DIFFBADGER_SECRET_KEY or a file in
// the data folder created on first start, readable only by the service user.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Sealer = {
  seal(plain: string): string;
  open(sealed: string): string;
  // A stable secret for one purpose, derived from the key with HMAC-SHA256.
  derive(label: string): string;
};

export function loadKey(dataDir: string, env = process.env): Buffer {
  if (env.DIFFBADGER_SECRET_KEY) {
    const key = Buffer.from(env.DIFFBADGER_SECRET_KEY, "base64");
    if (key.length !== 32)
      throw Error("DIFFBADGER_SECRET_KEY must be 32 bytes, base64 encoded");
    return key;
  }
  const file = join(dataDir, "secret.key");
  if (!existsSync(file))
    writeFileSync(file, randomBytes(32).toString("base64") + "\n", {
      mode: 0o600,
      flag: "wx",
    });
  const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  if (key.length !== 32) throw Error(`${file} must hold 32 base64 bytes`);
  return key;
}

// AES-256-GCM, stored as "v1.<iv>.<tag>.<ciphertext>" in base64url parts.
export function sealer(key: Buffer): Sealer {
  return {
    derive(label) {
      return createHmac("sha256", key).update(label).digest("base64url");
    },
    seal(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([
        cipher.update(plain, "utf8"),
        cipher.final(),
      ]);
      return ["v1", iv, cipher.getAuthTag(), body]
        .map((p) => (typeof p === "string" ? p : p.toString("base64url")))
        .join(".");
    },
    open(sealed) {
      const [version, iv, tag, body] = sealed.split(".");
      if (version !== "v1") throw Error("Unknown secret format");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(iv, "base64url"),
        { authTagLength: 16 },
      );
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([
        decipher.update(Buffer.from(body, "base64url")),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}

// Password hashing with scrypt (N=2^15, r=8, p=1), stored with its salt.
const N = 32768;
function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((done, fail) =>
    scrypt(
      password,
      salt,
      32,
      { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (e, k) => (e ? fail(e) : done(k)),
    ),
  );
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt.${N}.${salt.toString("base64url")}.${key.toString("base64url")}`;
}

export async function checkPassword(password: string, stored: string) {
  const [kind, n, salt, key] = stored.split(".");
  if (kind !== "scrypt" || Number(n) !== N) return false;
  const actual = await derive(password, Buffer.from(salt, "base64url"));
  const expected = Buffer.from(key, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
