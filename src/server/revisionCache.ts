import type { RepoFile, ReviewMetrics } from "../shared/types.ts";
import type { HostClient, PathList, RepoRef } from "./hosts/types.ts";

type Value = PathList | RepoFile | null;

// One cache per host client. Replacing credentials discards the client.
// Only immutable trees and trusted instruction files enter this cache.
export function revisionCache(maxBytes = 8 * 1024 * 1024) {
  const entries = new Map<string, { value: Value; size: number }>();
  const pending = new Map<string, Promise<Value>>();
  let bytes = 0;

  async function get<T extends Value>(
    key: string,
    load: () => Promise<T>,
    metrics: ReviewMetrics,
  ): Promise<T> {
    const hit = entries.get(key);
    if (hit) {
      metrics.hits++;
      entries.delete(key);
      entries.set(key, hit);
      return hit.value as T;
    }
    const running = pending.get(key);
    if (running) {
      metrics.hits++;
      return running as Promise<T>;
    }
    metrics.misses++;
    const read = load();
    pending.set(key, read);
    try {
      const value = await read;
      if (Array.isArray(value) && value.truncated) return value;
      const size =
        Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value));
      if (size <= maxBytes) {
        while (
          entries.size &&
          (bytes + size > maxBytes || entries.size >= 512)
        ) {
          const oldest = entries.keys().next().value!;
          bytes -= entries.get(oldest)!.size;
          entries.delete(oldest);
        }
        entries.set(key, { value, size });
        bytes += size;
      }
      return value;
    } finally {
      pending.delete(key);
    }
  }

  return function atRevision(
    client: Pick<HostClient, "listFiles" | "readFile">,
    ref: RepoRef,
    revision: string,
    metrics: ReviewMetrics,
  ) {
    const key = (path: string | null) =>
      JSON.stringify([
        ref.connectionId,
        ref.externalId,
        ref.extra,
        revision,
        path,
      ]);
    const immutable = /^[0-9a-f]{40}$/i.test(revision);
    let truncated = false;
    return {
      get truncated() {
        return truncated;
      },
      async listFiles() {
        const load = () => client.listFiles(ref, revision);
        const paths = await (immutable
          ? get(key(null), load, metrics)
          : load());
        if (paths.truncated) truncated = true;
        return paths;
      },
      instruction(path: string) {
        const load = () => client.readFile(ref, revision, path);
        return immutable ? get(key(path), load, metrics) : load();
      },
    };
  };
}

export type Revision = ReturnType<ReturnType<typeof revisionCache>>;
