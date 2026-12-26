// Providers: API keys only. Spending limits are set at the provider itself.
import { useState } from "react";
import { Plus, KeyRound, Trash2, Info, PlugZap, RefreshCw } from "lucide-react";
import {
  useStore,
  ago,
  lastReviewText,
  keySpend,
  spendText,
  withinDays,
  addProvider,
  testProvider,
  replaceKey,
  removeProvider,
  type Provider,
  type ProviderKind,
} from "./data.ts";
import { Connections } from "./Connections.tsx";
import { Dialog, Field, Empty } from "./ui.tsx";
import {
  toast,
  useFirstLoad,
  SkeletonHead,
  SkeletonRows,
  StatusChip,
} from "./feedback.tsx";
import { HostBadge } from "./Repositories.tsx";

async function testKey(p: Provider) {
  let detail = "";
  await toast.run(
    `Testing ${p.label}…`,
    () => `${p.label} works: ${detail}`,
    async () => {
      const check = await testProvider(p.id);
      detail = check.detail;
      if (!check.ok)
        throw new Error(`${p.label} was rejected: ${check.detail}`);
    },
  );
}

export function Providers() {
  const { providers, repos, reviews } = useStore();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<Provider | null>(null);
  const loading = useFirstLoad();
  if (loading)
    return (
      <>
        <SkeletonHead />
        <SkeletonRows rows={2} cols={4} />
      </>
    );
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Providers</h1>
          <p className="dim">
            API keys your repositories review with, and the code hosts they live
            on.
          </p>
        </div>
        <button className="primary" onClick={() => setAdding(true)}>
          <Plus /> Add API key
        </button>
      </div>
      <p className="notice">
        <Info /> Set spending limits in your provider's console. DiffBadger
        tracks what you spend on Analytics but does not cap it.
      </p>
      {providers.length === 0 ? (
        <Empty title="No API keys yet" />
      ) : (
        <table className="table key-table">
          <thead>
            <tr>
              <th>Key</th>
              <th>Status</th>
              <th>Used by</th>
              <th className="num">Cost, 30 days</th>
              <th className="num">Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {providers.map((p) => {
              const mine = repos.filter(
                (r) =>
                  r.providerId === p.id ||
                  r.options?.fallback?.providerId === p.id,
              );
              // Cost and last use come from the calls this key served, not
              // from every review of the repositories that list it.
              const cost = keySpend(withinDays(reviews, 30), p.id);
              const { last } = keySpend(reviews, p.id);
              return (
                <tr key={p.id}>
                  <td>
                    <div className="row">
                      <KeyRound />
                      <div>
                        <strong>{p.label}</strong>
                        <div className="dim small mono">
                          {p.kind} · ••••{p.keyTail}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td>
                    {p.check ? (
                      <span
                        data-hint={`${p.check.ok ? "Key works" : "Key rejected"}\n${p.check.detail}\nTested ${ago(p.check.at)}`}
                      >
                        <StatusChip status={p.check.ok ? "on" : "warn"}>
                          {p.check.ok ? "Working" : "Rejected"}
                        </StatusChip>
                      </span>
                    ) : (
                      <span className="dim small">Not tested</span>
                    )}
                  </td>
                  <td>
                    <div className="key-repos">
                      {mine.length === 0 && <span className="dim">Unused</span>}
                      {mine.map((r) => (
                        <a
                          className="repo-name"
                          key={r.id}
                          href={"#Repositories/" + r.id}
                        >
                          <HostBadge host={r.host} />
                          <span className="ellipsis">{r.name}</span>
                        </a>
                      ))}
                    </div>
                  </td>
                  <td className="num" data-label="Cost, 30 days">
                    {spendText(cost)}
                  </td>
                  <td
                    data-label="Last used"
                    className="num dim"
                    data-hint={`Added ${new Date(p.addedAt).toLocaleDateString()}`}
                  >
                    {lastReviewText(last, p.addedAt)}
                  </td>
                  <td className="num key-actions">
                    {removing === p.id ? (
                      <span className="row end">
                        <button
                          className="ghost"
                          onClick={() => setRemoving(null)}
                        >
                          Cancel
                        </button>
                        <button
                          className="bad"
                          disabled={mine.length > 0}
                          data-hint={
                            mine.length > 0
                              ? "Move its repositories to another key first"
                              : undefined
                          }
                          onClick={() => {
                            setRemoving(null);
                            void toast.run(
                              `Removing ${p.label}…`,
                              `Removed ${p.label}`,
                              () => removeProvider(p.id),
                            );
                          }}
                        >
                          Remove
                        </button>
                      </span>
                    ) : (
                      <span className="row end">
                        <button
                          className="icon"
                          aria-label={"Test " + p.label}
                          data-hint="Test key"
                          onClick={() => void testKey(p)}
                        >
                          <PlugZap />
                        </button>
                        <button
                          className="icon"
                          aria-label={"Replace " + p.label}
                          data-hint={`Replace key\n${mine.length ? `${mine.length} repositories keep using it` : "Swap in a new key"}`}
                          onClick={() => setReplacing(p)}
                        >
                          <RefreshCw />
                        </button>
                        <button
                          className="icon"
                          aria-label={"Remove " + p.label}
                          data-hint="Remove key"
                          onClick={() => setRemoving(p.id)}
                        >
                          <Trash2 />
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <Connections />
      {adding && <AddKey onClose={() => setAdding(false)} />}
      {replacing && (
        <ReplaceKey
          provider={replacing}
          repoCount={
            repos.filter(
              (r) =>
                r.providerId === replacing.id ||
                r.options?.fallback?.providerId === replacing.id,
            ).length
          }
          onClose={() => setReplacing(null)}
        />
      )}
    </>
  );
}

export function AddKey({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<ProviderKind>("Anthropic");
  const [label, setLabel] = useState("");
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const valid =
    key.trim().length >= 8 && (kind !== "OpenAI-compatible" || baseUrl.trim());
  const save = async () => {
    const name = label.trim() || kind;
    setBusy(true);
    setError("");
    try {
      await addProvider({
        kind,
        label: name,
        key: key.trim(),
        baseUrl: baseUrl.trim() || undefined,
      });
      toast.done(`${name} key added`);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="Add API key"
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
            {busy ? "Testing key…" : "Test and add"}
          </button>
        </>
      }
    >
      <Field label="Provider">
        <div className="segmented">
          {(["Anthropic", "OpenAI", "OpenAI-compatible"] as ProviderKind[]).map(
            (k) => (
              <button
                key={k}
                aria-pressed={kind === k}
                onClick={() => setKind(k)}
              >
                {k}
              </button>
            ),
          )}
        </div>
      </Field>
      {kind === "OpenAI-compatible" && (
        <Field label="Base URL">
          <input
            value={baseUrl}
            placeholder="https://llm.example.com/v1"
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </Field>
      )}
      <Field
        label="Name"
        hint="Optional. Shown when you pick a key for a repository."
      >
        <input
          value={label}
          placeholder={kind}
          onChange={(e) => setLabel(e.target.value)}
        />
      </Field>
      <Field
        label="API key"
        hint="Stored on the server. Only the last four characters are shown again."
      >
        <input
          type="password"
          autoComplete="off"
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
      </Field>
      {error && <p className="form-error">{error}</p>}
    </Dialog>
  );
}

// Swap the secret behind an existing key. Repositories keep pointing at the
// same entry, so none of them need changing.
function ReplaceKey(props: {
  provider: Provider;
  repoCount: number;
  onClose: () => void;
}) {
  const { provider: p } = props;
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const valid = key.trim().length >= 8 && !busy;
  const save = async () => {
    const tail = key.trim().slice(-4);
    setBusy(true);
    setError("");
    try {
      await replaceKey(p.id, key.trim());
      toast.done(`${p.label} key replaced (••••${tail})`);
      props.onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`Replace ${p.label} key`}
      onClose={props.onClose}
      footer={
        <>
          <button className="ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={!valid}
            onClick={() => void save()}
          >
            {busy ? "Testing key…" : "Test and replace"}
          </button>
        </>
      }
    >
      <p className="dim small">
        {props.repoCount
          ? `${props.repoCount} ${props.repoCount === 1 ? "repository uses" : "repositories use"} this key and keep working with the new one.`
          : "No repositories use this key yet."}{" "}
        The new key is tested first; the current one (••••{p.keyTail}) stays in
        use if the test fails. Revoke the old key at {p.kind} afterwards.
      </p>
      <Field label="New API key">
        <input
          type="password"
          autoComplete="off"
          autoFocus
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && valid && void save()}
        />
      </Field>
      {error && <p className="form-error">{error}</p>}
    </Dialog>
  );
}
