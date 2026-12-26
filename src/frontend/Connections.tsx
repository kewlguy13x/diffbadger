// Code host connections: GitHub Apps and Azure DevOps organizations. Shown on
// Providers and inside Add repository when nothing is connected yet.
import { useState } from "react";
import { ExternalLink, KeyRound, Trash2 } from "lucide-react";
import {
  ago,
  connectAzure,
  connectGitHubApp,
  createGitHubApp,
  removeConnection,
  replaceAzureCredential,
  useStore,
  type AzureCredentialInput,
  type Connection,
  type Host,
} from "./data.ts";
import { Dialog, Field } from "./ui.tsx";
import { toast } from "./feedback.tsx";
import { HostBadge } from "./Repositories.tsx";

export function ConnectButtons({ compact }: { compact?: boolean }) {
  const [open, setOpen] = useState<Host | null>(null);
  return (
    <>
      <div className={compact ? "connect-buttons compact" : "connect-buttons"}>
        <button className="ghost" onClick={() => setOpen("GitHub")}>
          <HostBadge host="GitHub" /> Connect GitHub
        </button>
        <button className="ghost" onClick={() => setOpen("Azure DevOps")}>
          <HostBadge host="Azure DevOps" /> Connect Azure DevOps
        </button>
      </div>
      {open === "GitHub" && <ConnectGitHub onClose={() => setOpen(null)} />}
      {open === "Azure DevOps" && (
        <ConnectAzure onClose={() => setOpen(null)} />
      )}
    </>
  );
}

export function Connections() {
  const { connections, repos } = useStore();
  const [removing, setRemoving] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<Connection | null>(null);
  return (
    <section className="card">
      <div className="section-head">
        <div>
          <h2>Code hosts</h2>
          <p className="dim small subtitle">
            Where your repositories live. DiffBadger reads pull requests and
            posts reviews through these.
          </p>
        </div>
      </div>
      {connections.length === 0 ? (
        <p className="dim">Nothing connected yet.</p>
      ) : (
        <ul className="connection-list">
          {connections.map((c) => {
            const using = repos.filter((r) => r.connectionId === c.id);
            return (
              <li key={c.id}>
                <HostBadge host={c.host} />
                <div className="grow">
                  <strong>{c.name}</strong>
                  <div className="dim small">
                    {c.host === "GitHub"
                      ? "GitHub App"
                      : c.credential === "servicePrincipal"
                        ? "Azure DevOps organization · service principal"
                        : "Azure DevOps organization · personal access token"}{" "}
                    · added {ago(c.addedAt)} ·{" "}
                    {using.length
                      ? `${using.length} ${using.length === 1 ? "repository" : "repositories"}`
                      : "no repositories"}
                    {c.secretExpiresOn && (
                      <SecretExpiry date={c.secretExpiresOn} />
                    )}
                  </div>
                </div>
                {c.host === "Azure DevOps" && (
                  <button
                    className="icon"
                    aria-label={`Replace credentials for ${c.name}`}
                    data-hint="Replace credentials"
                    onClick={() => setReplacing(c)}
                  >
                    <KeyRound />
                  </button>
                )}
                <a
                  className="icon-link"
                  href={c.url}
                  target="_blank"
                  rel="noreferrer"
                  data-hint={`Open on ${c.host}`}
                  aria-label={`Open ${c.name} on ${c.host}`}
                >
                  <ExternalLink />
                </a>
                {removing === c.id ? (
                  <span className="row end">
                    <button className="ghost" onClick={() => setRemoving(null)}>
                      Cancel
                    </button>
                    <button
                      className="bad"
                      disabled={using.length > 0}
                      data-hint={
                        using.length
                          ? "Remove its repositories first"
                          : undefined
                      }
                      onClick={() =>
                        void toast.run(
                          `Removing ${c.name}…`,
                          `Removed ${c.name}`,
                          () => removeConnection(c.id),
                        )
                      }
                    >
                      Remove
                    </button>
                  </span>
                ) : (
                  <button
                    className="icon"
                    aria-label={`Remove ${c.name}`}
                    data-hint="Remove connection"
                    onClick={() => setRemoving(c.id)}
                  >
                    <Trash2 />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ConnectButtons />
      {replacing && (
        <ConnectAzure
          replacing={replacing}
          onClose={() => setReplacing(null)}
        />
      )}
    </section>
  );
}

const DAY_MS = 86_400_000;
// Warn this long before a client secret runs out.
const EXPIRY_WARNING_DAYS = 30;

function SecretExpiry({ date }: { date: string }) {
  // The date is the last day the secret works, in the admin's own calendar.
  const end = new Date(`${date}T23:59:59`);
  const days = Math.ceil((end.getTime() - Date.now()) / DAY_MS);
  const label = end.toLocaleDateString(undefined, { dateStyle: "medium" });
  if (days < 0)
    return <span className="expired"> · secret expired {label}</span>;
  if (days <= EXPIRY_WARNING_DAYS)
    return (
      <span className="expiring">
        {" "}
        · secret expires {label} ({days === 0 ? "today" : `${days}d`})
      </span>
    );
  return <span> · secret expires {label}</span>;
}

function ConnectGitHub({ onClose }: { onClose: () => void }) {
  const [manual, setManual] = useState(false);
  const [name, setName] = useState("");
  const [organization, setOrganization] = useState("");
  const [appId, setAppId] = useState("");
  const [slug, setSlug] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [hookUrl, setHookUrl] = useState("");
  const { delivery } = useStore();
  const create = async () => {
    setBusy(true);
    setError("");
    try {
      await createGitHubApp({
        name: name.trim() || undefined,
        organization: organization.trim() || undefined,
      });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const saveManual = async () => {
    setBusy(true);
    setError("");
    try {
      const out = await connectGitHubApp({
        appId: appId.trim(),
        slug: slug.trim(),
        privateKey: privateKey.trim(),
        webhookSecret: webhookSecret.trim(),
      });
      toast.done(`Connected ${slug.trim()}`);
      if (out.hookUrl) setHookUrl(out.hookUrl);
      else onClose();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  if (hookUrl)
    return (
      <Dialog
        title="GitHub App connected"
        onClose={onClose}
        footer={
          <button className="primary" onClick={onClose}>
            Done
          </button>
        }
      >
        <p>
          Set the app's webhook URL on GitHub to this address so pull request
          events reach DiffBadger:
        </p>
        <pre className="copy-block">{hookUrl}</pre>
        <p className="dim small">
          Until then DiffBadger still finds new pull requests by checking every
          few minutes.
        </p>
      </Dialog>
    );
  return (
    <Dialog
      title="Connect GitHub"
      onClose={onClose}
      footer={
        <>
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          {manual ? (
            <button
              className="primary"
              disabled={
                busy ||
                !/^\d+$/.test(appId.trim()) ||
                !slug.trim() ||
                privateKey.length < 100 ||
                (delivery.webhooks && webhookSecret.length < 8)
              }
              onClick={() => void saveManual()}
            >
              Connect app
            </button>
          ) : (
            <button
              className="primary"
              disabled={busy}
              onClick={() => void create()}
            >
              Create app on GitHub
            </button>
          )}
        </>
      }
    >
      {manual ? (
        <>
          <p className="dim small">
            Use a GitHub App you already made. It needs read access to contents
            and metadata and write access to pull requests and issues
            {delivery.webhooks
              ? ", and the pull request and issue comment events."
              : ". DiffBadger checks for changes itself, so the app needs no webhook."}
          </p>
          <div className="two">
            <Field label="App ID">
              <input
                value={appId}
                inputMode="numeric"
                onChange={(e) => setAppId(e.target.value)}
              />
            </Field>
            <Field label="App slug" hint="From the app's URL">
              <input
                value={slug}
                placeholder="my-reviewer"
                onChange={(e) => setSlug(e.target.value)}
              />
            </Field>
          </div>
          <Field
            label="Private key"
            hint="The .pem file GitHub generated, pasted whole"
          >
            <textarea
              rows={5}
              className="mono"
              value={privateKey}
              spellCheck={false}
              onChange={(e) => setPrivateKey(e.target.value)}
            />
          </Field>
          {delivery.webhooks && (
            <Field label="Webhook secret">
              <input
                type="password"
                autoComplete="off"
                value={webhookSecret}
                onChange={(e) => setWebhookSecret(e.target.value)}
              />
            </Field>
          )}
          <button className="link-button" onClick={() => setManual(false)}>
            Create a new app instead
          </button>
        </>
      ) : (
        <>
          <p>
            DiffBadger creates a private GitHub App for you. GitHub asks you to
            confirm, then you pick the repositories it can see. Reviews post as
            the app, not as you.
          </p>
          <Field label="App name" hint="Optional. Must be unique on GitHub.">
            <input
              value={name}
              placeholder="DiffBadger"
              maxLength={34}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field
            label="Organization"
            hint="Only for an organization's repositories. Leave empty for your own."
          >
            <input
              value={organization}
              placeholder="my-org"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => setOrganization(e.target.value)}
            />
          </Field>
          <button className="link-button" onClick={() => setManual(true)}>
            Use an existing GitHub App
          </button>
        </>
      )}
      {error && <p className="form-error">{error}</p>}
    </Dialog>
  );
}

// Connects an Azure DevOps organization, or with `replacing` swaps the
// credential of one already connected.
function ConnectAzure({
  onClose,
  replacing,
}: {
  onClose: () => void;
  replacing?: Connection;
}) {
  const [orgUrl, setOrgUrl] = useState("");
  const [kind, setKind] = useState<AzureCredentialInput["kind"]>(
    replacing?.credential ?? "pat",
  );
  const [pat, setPat] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const { delivery } = useStore();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const guid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const validCredential =
    kind === "pat"
      ? pat.trim().length >= 20
      : tenantId.trim().length > 0 &&
        guid.test(clientId.trim()) &&
        clientSecret.trim().length >= 8;
  const valid =
    validCredential && (!!replacing || /^https?:\/\/.+/.test(orgUrl.trim()));
  const credential = (): AzureCredentialInput =>
    kind === "pat"
      ? { kind, pat: pat.trim() }
      : {
          kind,
          tenantId: tenantId.trim(),
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
          secretExpiresOn: expiresOn || null,
        };
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      if (replacing) {
        await replaceAzureCredential(replacing.id, credential());
        toast.done(`Replaced the credentials for ${replacing.name}`);
      } else {
        await connectAzure(orgUrl.trim(), credential());
        toast.done("Connected Azure DevOps");
      }
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const hooks = delivery.webhooks;
  return (
    <Dialog
      title={
        replacing
          ? `Replace credentials for ${replacing.name}`
          : "Connect Azure DevOps"
      }
      onClose={onClose}
      footer={
        <>
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={!valid || busy}
            onClick={() => void save()}
          >
            {busy ? "Checking…" : replacing ? "Replace" : "Connect"}
          </button>
        </>
      }
    >
      {replacing ? (
        <p className="dim small">
          DiffBadger checks the new credentials can see every repository added
          from this organization before it switches. Earlier review comments
          stay recognised.
        </p>
      ) : (
        <Field label="Organization URL">
          <input
            value={orgUrl}
            placeholder="https://dev.azure.com/contoso"
            autoFocus
            onChange={(e) => setOrgUrl(e.target.value)}
          />
        </Field>
      )}
      <Field label="Sign in with" group>
        <div className="segmented">
          <button aria-pressed={kind === "pat"} onClick={() => setKind("pat")}>
            Personal access token
          </button>
          <button
            aria-pressed={kind === "servicePrincipal"}
            onClick={() => setKind("servicePrincipal")}
          >
            Service principal
          </button>
        </div>
      </Field>
      {kind === "pat" ? (
        <Field
          label="Personal access token"
          hint={
            hooks
              ? "Scopes: Code (Read), Pull Request Threads (Read & write) and Service Hooks (Read, write & manage), plus Work Items (Read) if a repository uses Linked work. Reviews post under the token owner's name; use a dedicated account if you can."
              : "Scopes: Code (Read) and Pull Request Threads (Read & write), plus Work Items (Read) if a repository uses Linked work. Reviews post under the token owner's name; use a dedicated account if you can."
          }
        >
          <input
            type="password"
            autoComplete="off"
            value={pat}
            onChange={(e) => setPat(e.target.value)}
          />
        </Field>
      ) : (
        <>
          <p className="dim small">
            An Entra ID app registration with a client secret. Add it to the
            organization as a user with Basic access and give it Read on the
            repositories and Contribute to pull requests
            {hooks
              ? ", plus permission to view and edit service hook subscriptions in each project"
              : ""}
            . Add Read on work items if a repository uses Linked work. Reviews
            post as the app, not as a person.
          </p>
          <div className="two">
            <Field label="Tenant ID" hint="Directory ID or domain">
              <input
                value={tenantId}
                spellCheck={false}
                className="mono"
                placeholder="contoso.onmicrosoft.com"
                onChange={(e) => setTenantId(e.target.value)}
              />
            </Field>
            <Field label="Client ID" hint="Application (client) ID">
              <input
                value={clientId}
                spellCheck={false}
                className="mono"
                onChange={(e) => setClientId(e.target.value)}
              />
            </Field>
          </div>
          <Field label="Client secret" hint="The secret's value, not its ID">
            <input
              type="password"
              autoComplete="off"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
            />
          </Field>
          <Field
            label="Secret expires"
            hint="Optional. Microsoft does not tell DiffBadger, so enter it to be warned 30 days before."
          >
            <input
              type="date"
              value={expiresOn}
              onChange={(e) => setExpiresOn(e.target.value)}
            />
          </Field>
        </>
      )}
      {error && <p className="form-error">{error}</p>}
    </Dialog>
  );
}
