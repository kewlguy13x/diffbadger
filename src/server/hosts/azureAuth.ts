// How DiffBadger signs in to Azure DevOps: a personal access token, or an
// Entra ID service principal using the client credentials flow.
import { HostError } from "./shared.ts";

export type AzureCredential =
  | { kind: "pat"; pat: string }
  | {
      kind: "servicePrincipal";
      tenantId: string;
      clientId: string;
      clientSecret: string;
    };

export type AzureAuth = {
  // The Authorization header for the next Azure DevOps request.
  header(): Promise<string>;
  // Drops a cached access token after Azure DevOps rejected it, so the next
  // header() signs in again. Returns false when there is nothing to renew.
  renew(): boolean;
  kind: AzureCredential["kind"];
};

// Azure DevOps' fixed application ID in Entra ID; tokens for it carry this audience.
export const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
export const DEFAULT_LOGIN_URL = "https://login.microsoftonline.com";
// Sign in again this long before the token expires, so a request started just
// before expiry does not reach Azure DevOps with a dead token.
const REFRESH_EARLY_MS = 5 * 60_000;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A tenant is a directory ID (GUID) or a verified domain such as contoso.onmicrosoft.com.
const TENANT =
  /^(?:[0-9a-f-]{36}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

export const isTenantId = (value: string) => TENANT.test(value.trim());
export const isClientId = (value: string) => GUID.test(value.trim());

// Microsoft sign-in error codes (AADSTS) worth a plain explanation. The rest
// show Microsoft's own description.
const SIGN_IN_ERRORS: Record<number, string> = {
  7000215: "Microsoft sign-in rejected the client secret",
  7000222: "The service principal's client secret has expired",
  700016: "No application with that client ID exists in the tenant",
  90002: "Microsoft sign-in does not know that tenant",
  900023: "The tenant ID is not valid",
  7000112: "The application is disabled in the tenant",
};

export function createAzureAuth(
  credential: AzureCredential,
  options: { loginUrl?: string; now?: () => number } = {},
): AzureAuth {
  if (credential.kind === "pat") {
    const header =
      "Basic " + Buffer.from(":" + credential.pat).toString("base64");
    return { kind: "pat", header: async () => header, renew: () => false };
  }

  const loginUrl = (options.loginUrl ?? DEFAULT_LOGIN_URL).replace(/\/+$/, "");
  const now = options.now ?? Date.now;
  let cached: { header: string; refreshAt: number } | null = null;
  // One sign-in at a time; concurrent requests wait for the same token.
  let pending: Promise<string> | null = null;

  async function signIn(): Promise<string> {
    const { tenantId, clientId, clientSecret } = credential as Extract<
      AzureCredential,
      { kind: "servicePrincipal" }
    >;
    const started = now();
    let response: Response;
    try {
      response = await fetch(
        `${loginUrl}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: clientId,
            client_secret: clientSecret,
            scope: `${AZURE_DEVOPS_RESOURCE}/.default`,
          }).toString(),
          redirect: "manual",
        },
      );
    } catch {
      throw new HostError(502, "Could not reach Microsoft sign-in");
    }
    const text = await response.text();
    let body: {
      access_token?: string;
      expires_in?: number | string;
      error?: string;
      error_description?: string;
      error_codes?: number[];
    } = {};
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON; handled below.
    }
    // Throttling and outages at Microsoft are temporary, not a bad
    // credential, so they keep the statuses that are retried.
    if (response.status === 429)
      throw new HostError(429, "Microsoft sign-in is rate limiting requests");
    if (response.status >= 500)
      throw new HostError(
        502,
        `Microsoft sign-in is unavailable (${response.status})`,
      );
    if (!response.ok || !body.access_token) {
      const code = body.error_codes?.find((c) => SIGN_IN_ERRORS[c]);
      if (code) throw new HostError(401, SIGN_IN_ERRORS[code]);
      // The first line of Microsoft's description names the problem; the rest
      // is trace and correlation IDs.
      const why = body.error_description?.split(/\r?\n/)[0]?.slice(0, 200);
      throw new HostError(
        response.ok ? 502 : 401,
        why
          ? `Microsoft sign-in failed: ${why}`
          : `Microsoft sign-in returned ${response.status}`,
      );
    }
    const lifetimeMs = Math.max(0, Number(body.expires_in) || 0) * 1000;
    cached = {
      header: `Bearer ${body.access_token}`,
      // Tokens that live less than the refresh margin are used once.
      refreshAt: started + Math.max(0, lifetimeMs - REFRESH_EARLY_MS),
    };
    return cached.header;
  }

  return {
    kind: "servicePrincipal",
    async header() {
      if (cached && now() < cached.refreshAt) return cached.header;
      pending ??= signIn().finally(() => {
        pending = null;
      });
      return pending;
    },
    renew() {
      cached = null;
      return true;
    },
  };
}
