// Sign-in screen, and first-run setup: the setup code from the server log
// plus the admin password.
import React, { useState } from "react";
import { finishSetup, signIn } from "./data.ts";
import { useDocumentTitle } from "./title.ts";

export function SignIn({ setup }: { setup: boolean }) {
  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useDocumentTitle(setup ? "Set up" : "Sign in");
  const mismatch = setup && confirm.length > 0 && confirm !== password;
  const valid = setup
    ? token.trim().length > 0 && password.length >= 10 && confirm === password
    : password.length > 0;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      if (setup) await finishSetup(token.trim(), password);
      else await signIn(password);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="signin">
      <form className="card signin-card" onSubmit={(e) => void submit(e)}>
        <div className="signin-brand">
          <img src="/favicon-192.png" alt="" />
          <span>DiffBadger</span>
        </div>
        <h1>{setup ? "Set up DiffBadger" : "Sign in"}</h1>
        <p className="dim">
          {setup
            ? "Choose the admin password. The setup code is printed in the server log when DiffBadger starts."
            : "Enter the admin password."}
        </p>
        {setup && (
          <label className="field">
            <span>Setup code</span>
            <input
              value={token}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setToken(e.target.value)}
            />
          </label>
        )}
        <label className="field">
          <span>{setup ? "Admin password" : "Password"}</span>
          <input
            type="password"
            autoFocus={!setup}
            autoComplete={setup ? "new-password" : "current-password"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {setup && <small className="dim">At least 10 characters.</small>}
        </label>
        {setup && (
          <label className="field">
            <span>Confirm password</span>
            <input
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
            {mismatch && (
              <small className="form-error">The passwords do not match.</small>
            )}
          </label>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" type="submit" disabled={!valid || busy}>
          {busy ? "One moment…" : setup ? "Finish setup" : "Sign in"}
        </button>
      </form>
    </div>
  );
}
