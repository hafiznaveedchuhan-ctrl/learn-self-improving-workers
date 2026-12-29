import { RETRIES, type RetryPolicy, type RunBudget, type Stop } from "./limits.ts";
import { ModelCallError } from "./model.ts";

export type Sleep = (ms: number) => Promise<unknown>;
export const realSleep: Sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export type Attempted<T> = { ok: true; value: T } | { ok: false; stop: Stop };

/**
 * One model call, tried again only for the service's own failures. The budget
 * is checked before every attempt, and no wait runs past the time limit.
 */
export async function callWithRetries<T>(
  attempt: (number: number, timeoutMs: number) => Promise<T>,
  budget: RunBudget,
  sleep: Sleep = realSleep,
  policy: RetryPolicy = RETRIES,
): Promise<Attempted<T>> {
  for (let number = 1; ; number++) {
    const stop = budget.check();
    if (stop) return { ok: false, stop };
    try {
      const timeoutMs = Math.max(1, Math.ceil(Math.min(policy.requestSeconds, budget.secondsLeft) * 1000));
      return { ok: true, value: await attempt(number, timeoutMs) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = (why: string, reason: "failed" | "service_failed" = "service_failed"): Attempted<T> => ({ ok: false, stop: { reason, detail: `${why}: ${message}` } });
      if (!(error instanceof ModelCallError) || !error.retryable) return failed("not worth a retry", "failed");
      if (number >= policy.attempts) return failed(`gave up after ${number} attempts`);
      // Jitter keeps many workers from coming back in the same instant.
      const wait = error.retryAfterSeconds ?? policy.firstWaitSeconds * 2 ** (number - 1) * (1 + Math.random() / 4);
      if (wait > policy.longestWaitSeconds) return failed(`the service asked for a wait of ${wait} s`);
      if (wait >= budget.secondsLeft) {
        return failed(`${budget.timeUp(`the next retry would wait ${wait.toFixed(0)} s after ${budget.seconds.toFixed(0)} s`).detail}`);
      }
      console.error(`Attempt ${number} failed (${message.slice(0, 120)}). Waiting ${wait.toFixed(1)} s.`);
      await sleep(wait * 1000);
    }
  }
}
