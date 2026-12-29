// What the worker does when something it depends on fails. Every number of it stands here, and RUNBOOK.md explains it.
// Step 16's design call. Claude's working defaults, not yet decided by me.
//
// Three rules stand above these numbers. Every recovery starts from the records: the action layer reads its ledger and
// its actions before it writes. Nothing is settled twice or without its approval. One company's trouble stays with it.
import type { Fault } from "./faults.ts";

/** One model call: tried again with longer and longer waits. A wait that the service names itself counts first. */
export const MODEL_CALL = {
  /** Attempts at one call, the first one included. */
  attempts: 5,
  /** Waits of 1, 2, 4 and 8 seconds, unless the service names its own wait. */
  firstWaitSeconds: 1,
  /** A longer wait means a daily limit, which this run can't sit out. */
  longestWaitSeconds: 90,
  /** The deadline of one attempt. */
  requestSeconds: 60,
};
/** One reading call to the connector. It changes nothing there, so it may be repeated. */
export const CONNECTOR_CALL = { attempts: 3, firstWaitSeconds: 1, requestSeconds: 15 };
/** Postgres: a longer connection or query is given up, and the step around it starts again. */
export const DATABASE = { connectSeconds: 8, querySeconds: 15 };
/** One step of the payment run. The waits are 10, 20, 40, 80 and 160 seconds. */
export const WORKFLOW_STEP = { retries: 5, firstWaitSeconds: 10, timeoutMinutes: 5 };
/** The outbox: a sender that says nothing for this long is dead, and the row is sent again with the same key. Failed sends wait 2, 4, 8 minutes and so on. */
export const OUTBOX = { claimSeconds: 60, longestWaitMinutes: 60 };
/** A payment run that a fault cut short: the company pauses, and a new run starts by itself after these waits. After the last one a person decides. */
export const RECOVERY = { waitsMinutes: [15, 60, 240] };
/** An open payment run is looked at after this time, in case its Workflow has died. */
export const LEFT_LYING_MINUTES = 15;

/** The same rules with short waits for a drill on this computer. The number of tries never changes. */
export const stepRetry = (drill: boolean) =>
  drill
    ? ({ retries: { limit: WORKFLOW_STEP.retries, delay: "1 second", backoff: "constant" }, timeout: "5 minutes" } as const)
    : ({ retries: { limit: WORKFLOW_STEP.retries, delay: `${WORKFLOW_STEP.firstWaitSeconds} seconds`, backoff: "exponential" }, timeout: `${WORKFLOW_STEP.timeoutMinutes} minutes` } as const);
/** Seconds until each new run that starts by itself. */
export const recoveryWaits = (drill: boolean): number[] => RECOVERY.waitsMinutes.map((minutes) => (drill ? 2 : minutes * 60));
export const leftLyingSeconds = (drill: boolean): number => (drill ? 5 : LEFT_LYING_MINUTES * 60);

type Answer = "retry" | "slow down" | "pause the company" | "start again";
export interface Plan {
  /** In this order. */
  does: Answer[];
  /** The whole time from the first failure until a person must decide, or why there is no such time. */
  gives_up: string;
}
export const ON_FAULT: Record<Fault, Plan> = {
  api_overload: { does: ["retry", "pause the company"], gives_up: "after 5 attempts in a run, and 3 more runs in about 5 hours" },
  rate_limited: { does: ["slow down", "pause the company"], gives_up: "at once when the wait is longer than 90 seconds, and after 3 more runs in about 5 hours" },
  db_slow: { does: ["retry", "pause the company"], gives_up: "after 6 tries of a step in about 5 minutes, and 3 more runs in about 5 hours" },
  connector_timeout: { does: ["retry", "pause the company"], gives_up: "after 3 tries of a call, and 3 more runs in about 5 hours" },
  step_crash: { does: ["start again", "pause the company"], gives_up: "after 6 tries of a step, and 3 more runs in about 5 hours" },
  dispatcher_crash: { does: ["start again"], gives_up: "never: an approved payment stays in the outbox until accounting confirms it" },
};
