// My design call for step 2 lives here: every number and the retry policy.

export const LIMITS = {
  turns: 15,
  dollars: 0.15,
  seconds: 120,
};
export type Limits = typeof LIMITS;

export const RETRIES = {
  /** Attempts at one model call, the first one included. */
  attempts: 5,
  /** Waits of 1, 2, 4 and 8 seconds, unless the service names its own wait. */
  firstWaitSeconds: 1,
  /** A longer wait means a daily limit, which this run can't sit out. */
  longestWaitSeconds: 90,
  /** The deadline of one attempt. */
  requestSeconds: 60,
};
export type RetryPolicy = typeof RETRIES;

export type StopReason = "finished" | "turn_limit" | "cost_cap" | "time_limit" | "model_declined" | "waiting_for_approval" | "failed";

export interface Stop {
  reason: StopReason;
  detail: string;
}

/**
 * The run's limits, checked before every model call. The call already under
 * way is paid for, so the last one can take a run a little over its cap.
 */
export class RunBudget {
  turns = 0;
  dollars = 0;
  readonly limits: Limits;
  private readonly now: () => number;
  private readonly startedAt: number;

  /** `spent` is what the run used before it paused. A person's thinking time is not the run's. */
  constructor(limits: Limits = LIMITS, now: () => number = Date.now, spent: Limits = { turns: 0, dollars: 0, seconds: 0 }) {
    for (const [name, value] of Object.entries(limits)) {
      if (!(value > 0) || !Number.isFinite(value)) throw new Error(`The ${name} limit must be a number above zero.`);
    }
    this.limits = limits;
    this.now = now;
    this.turns = spent.turns;
    this.dollars = spent.dollars;
    this.startedAt = now() - spent.seconds * 1000;
  }

  get seconds(): number {
    return (this.now() - this.startedAt) / 1000;
  }

  get secondsLeft(): number {
    return this.limits.seconds - this.seconds;
  }

  check(): Stop | undefined {
    const { turns, dollars } = this.limits;
    if (this.turns >= turns) return { reason: "turn_limit", detail: `made ${this.turns} of ${turns} turns` };
    if (this.dollars >= dollars) {
      return { reason: "cost_cap", detail: `spent $${this.dollars.toFixed(4)} of $${dollars}` };
    }
    if (this.secondsLeft <= 0) return this.timeUp(`ran for ${this.seconds.toFixed(0)} s`);
    return undefined;
  }

  timeUp(detail: string): Stop {
    return { reason: "time_limit", detail: `${detail}; the limit is ${this.limits.seconds} s` };
  }

  record(dollars: number): void {
    this.turns += 1;
    this.dollars += dollars;
  }
}
