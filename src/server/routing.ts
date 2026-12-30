import { review, ModelError, type ModelRoute, type Urls } from "./models.ts";
import type { CheckKind } from "./reviewChecks.ts";
import {
  priceOf,
  reviewCost,
  type Prices,
  type Usage,
  type Repository,
} from "../shared/types.ts";

type Target = Pick<Repository, "providerId" | "model">;
export function usageCost(
  prices: Prices["models"],
  model: string,
  usage: Usage[],
) {
  let total = 0;
  for (const call of usage) {
    // Retain the known rates even if another response has to be priced later.
    const cost =
      call.cost ?? reviewCost(priceOf(prices, call.model ?? model), [call]);
    call.cost = cost;
    if (cost !== null) total += cost;
  }
  return usage.some((c) => c.cost === null) ? null : total;
}

// One switch per job, including verification calls. Recheck approval before
// sending anything to a second provider, even on later batches.
export function reviewer(
  repo: Repository,
  urls: Urls,
  current: () => Repository | null,
  routeFor: (t: Target) => ModelRoute | null,
  beforeCall?: () => void,
) {
  const usage: Usage[] = [];
  const choice = repo.options?.fallback;
  const fallback =
    choice?.providerId === repo.providerId && choice.model === repo.model
      ? undefined
      : choice;
  let active: Target = repo;
  let fallbackReason: string | undefined;
  async function ask(
    system: string,
    user: string,
    checkState = false,
    checks?: CheckKind[],
  ) {
    for (let attempt = 0; ; attempt++) {
      const latest = current();
      if (
        !latest ||
        (active === fallback &&
          (latest.options?.fallback?.model !== active.model ||
            latest.options.fallback.providerId !== active.providerId))
      )
        throw new Error("The fallback is no longer approved");
      const route = routeFor(active);
      if (!route)
        throw new Error(
          "This repository's API key was removed. Pick a key on the Reviewer tab.",
        );
      try {
        const result = await review(
          {
            ...route,
            reasoningEffort: repo.options?.reasoningEffort ?? undefined,
          },
          urls,
          active.model,
          system,
          user,
          undefined,
          (call) =>
            usage.push({
              ...call,
              model: active.model,
              providerId: active.providerId,
            }),
          beforeCall,
          checkState,
          checks,
        );
        // An answer with a few dropped findings is still usable; only an
        // unreadable answer (a malformed ModelError) counts toward switching.
        return result;
      } catch (e) {
        if (
          !(e instanceof ModelError) ||
          !e.retryable ||
          !fallback ||
          active === fallback
        )
          throw e;
        if (e.malformed && !attempt) continue;
        fallbackReason = e.malformed
          ? "Repeated malformed answers"
          : e.status === 429
            ? "Primary rate limited"
            : "Primary unavailable";
      }
      active = fallback;
    }
  }
  return {
    ask,
    get model() {
      return active.model;
    },
    get reason() {
      return fallbackReason;
    },
    totals(prices: Prices["models"]) {
      return {
        usage,
        providerId: active.providerId,
        model: active.model,
        fallbackReason,
        inputTokens: usage.reduce((sum, c) => sum + c.inputTokens, 0),
        outputTokens: usage.reduce((sum, c) => sum + c.outputTokens, 0),
        cost: usageCost(prices, active.model, usage),
      };
    },
  };
}
