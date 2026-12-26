// What the parts of the review service share: storage, settings, host
// clients, and the few rules every part follows.
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import type { HostClient, RepoRef } from "./hosts/types.ts";
import type { Repository } from "../shared/types.ts";
import { ModelError } from "./models.ts";

export type StoredRepo = Repository & { extra: Record<string, string> };

export type Log = (message: string, data?: Record<string, unknown>) => void;

export type ServiceContext = {
  store: Store;
  config: Config;
  log: Log;
  clientFor(connectionId: string): HostClient;
  refFor(repo: StoredRepo): RepoRef;
  // The repository with the settings in effect (see service.ts).
  effective(repo: StoredRepo): StoredRepo;
};

// Raised by API handlers for a clean JSON error with a status.
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Marks command acknowledgements, which on Azure DevOps are posted under the
// token owner's name, so polling and webhooks do not treat them as commands.
export const REPLY_MARKER = "\n\n<!-- diffbadger:reply -->";

// The repository is still enrolled and in the publication mode it had when
// the work started. Nothing may be written for it otherwise.
export function stillCurrent(store: Store, repo: StoredRepo) {
  const saved = store.repo(repo.id);
  return !!saved && !!saved.options?.shadow === !!repo.options?.shadow;
}

// Still current and publishing to the host, not in shadow mode.
export const mayPublish = (store: Store, repo: StoredRepo) =>
  !repo.options?.shadow && stillCurrent(store, repo);

export function isRetryable(e: unknown) {
  if (e instanceof ModelError) return e.retryable;
  const status = (e as { status?: number }).status;
  return (
    typeof status === "number" &&
    (status === 0 || status === 429 || status >= 500)
  );
}

export function errorText(e: unknown) {
  return e instanceof Error ? e.message.slice(0, 300) : "Unexpected error";
}
