// Where a repository's settings live: the bar above the Triggers, Skipping
// and Comments tabs, and the dialog that writes the settings as a file.
import { useEffect, useRef, useState } from "react";
import {
  Lock,
  TriangleAlert,
  FileCode,
  RefreshCw,
  ExternalLink,
  Copy,
} from "lucide-react";
import {
  ago,
  checkSettingsFile,
  exportSettingsFile,
  fileUrl,
  SETTINGS_FILE,
  type Repository,
} from "./data.ts";
import { Dialog, copyText } from "./ui.tsx";
import { toast } from "./feedback.tsx";

export function SettingsFileBar({ repo }: { repo: Repository }) {
  const file = repo.settingsFile;
  const [checking, setChecking] = useState(false);
  const [exporting, setExporting] = useState(false);
  const check = async () => {
    setChecking(true);
    try {
      const next = await checkSettingsFile(repo.id, true);
      const status = next.settingsFile?.status;
      if (status === "invalid") toast.fail(`${SETTINGS_FILE} has errors`);
      else
        toast.done(
          status === "ok"
            ? `Using ${SETTINGS_FILE}`
            : `No ${SETTINGS_FILE} on ${repo.defaultBranch}`,
        );
    } catch (e) {
      toast.fail(`Could not read ${SETTINGS_FILE}: ${(e as Error).message}`);
    } finally {
      setChecking(false);
    }
  };
  const name = <code>{SETTINGS_FILE}</code>;
  const branch = <code>{file?.branch ?? repo.defaultBranch}</code>;
  const actions = (
    <span className="settings-file-actions">
      {file && file.status !== "none" && (
        <a
          className="button ghost small-button"
          href={fileUrl(repo, SETTINGS_FILE)}
          target="_blank"
          rel="noreferrer"
        >
          <ExternalLink /> Open file
        </a>
      )}
      {(!file || file.status === "none") && (
        <button
          className="ghost small-button"
          onClick={() => setExporting(true)}
        >
          <FileCode /> Export as {SETTINGS_FILE}
        </button>
      )}
      <button
        className="ghost small-button"
        disabled={checking}
        onClick={() => void check()}
      >
        <RefreshCw className={checking ? "spin" : undefined} /> Check again
      </button>
    </span>
  );

  return (
    <>
      {file?.status === "ok" ? (
        <div className="notice settings-file" role="status">
          <Lock />
          <div>
            <strong>Locked: set in {name}</strong>
            <p className="dim small">
              These settings come from {name} on {branch}, read{" "}
              {ago(file.readAt)}. Change them in the file; DiffBadger picks up
              the change within a minute.
            </p>
          </div>
          {actions}
        </div>
      ) : file?.status === "invalid" ? (
        <div className="notice warn settings-file" role="alert">
          <TriangleAlert />
          <div>
            <strong>{name} has errors</strong>
            <p className="dim small">
              The settings below apply until the file on {branch} is fixed:{" "}
              <code className="settings-file-error">{file.error}</code>
            </p>
          </div>
          {actions}
        </div>
      ) : (
        <div className="settings-file quiet">
          <p className="dim small">
            These settings are saved in DiffBadger. To keep them in the
            repository instead, commit a {name} to {branch}; this page then
            locks.
          </p>
          {actions}
        </div>
      )}
      {exporting && (
        <ExportDialog repo={repo} onClose={() => setExporting(false)} />
      )}
    </>
  );
}

function ExportDialog(props: { repo: Repository; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    exportSettingsFile(props.repo.id).then(
      (r) => setText(r.text),
      (e: Error) => setError(e.message),
    );
  }, [props.repo.id]);
  const copy = async () => {
    if (text === null) return;
    try {
      await copyText(text);
      toast.done(`${SETTINGS_FILE} copied`);
    } catch {
      area.current?.select();
      toast.fail("Copy failed. The text is selected; copy it with Ctrl+C.");
    }
  };
  return (
    <Dialog
      title={`Export as ${SETTINGS_FILE}`}
      onClose={props.onClose}
      wide
      footer={
        <>
          <button className="ghost" onClick={props.onClose}>
            Close
          </button>
          <button
            className="primary"
            disabled={text === null}
            onClick={() => void copy()}
          >
            <Copy /> Copy
          </button>
        </>
      }
    >
      <p className="dim small">
        This repository's current settings, with only what differs from the
        recommended defaults. Commit it as <code>{SETTINGS_FILE}</code> at the
        root of <code>{props.repo.defaultBranch}</code>. Once it is there, the
        settings on these tabs come from the file and lock here.
      </p>
      {error ? (
        <p className="notice warn">{error}</p>
      ) : (
        <textarea
          ref={area}
          className="settings-file-text"
          readOnly
          spellCheck={false}
          aria-label={SETTINGS_FILE}
          value={text ?? "Loading…"}
          rows={Math.min(24, Math.max(8, (text ?? "").split("\n").length + 1))}
        />
      )}
    </Dialog>
  );
}
