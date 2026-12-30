import { forBudget, type Actor, type Query } from "./db.ts";
import { holdIn, oneAtATime, OnHold } from "./holds.ts";

// What a company's runs may cost in one month, by the company's own clock. Every start asks here, in the transaction
// that writes the run's row, so two starts at the same moment can't both take the last dollars.

export interface Budget {
  /** Such as 2026-12. */
  month: string;
  /** The first day of the next one. */
  next: string;
  /** Null when Stockroom has set none. Then nothing starts. */
  dollars: number | null;
  /** The cost of the runs and dreams that have ended and of the files that were read, and the most that the open ones may still cost. */
  used: number;
}

const read = async (q: Query, orgId: string): Promise<Budget> => {
  const [row] = await q<Budget & Record<string, unknown>>(
    `WITH clock AS (SELECT coalesce((SELECT time_zone FROM companies WHERE org_id=$1),'UTC') AS zone),
     this AS (SELECT zone,date_trunc('month',now() AT TIME ZONE zone) AS first FROM clock)
     SELECT to_char(first,'YYYY-MM') AS month,to_char(first+interval '1 month','YYYY-MM-DD') AS next,
      (SELECT monthly_dollars FROM company_budgets WHERE org_id=$1)::float8 AS dollars,
      (SELECT coalesce(sum(CASE WHEN status='ended' THEN dollars ELSE greatest(dollars,reserved) END),0) FROM runs WHERE org_id=$1 AND started_at>=first AT TIME ZONE zone)::float8
       +(SELECT coalesce(sum(dollars+reserved),0) FROM files WHERE org_id=$1 AND read_at>=first AT TIME ZONE zone)::float8
       +(SELECT coalesce(sum(dollars+reserved),0) FROM dreams WHERE org_id=$1 AND started_at>=first AT TIME ZONE zone)::float8 AS used
     FROM this`,
    [orgId],
  );
  return row!;
};

const usd = (dollars: number) => `$${dollars.toFixed(2)}`;
/** Why a run that may cost this much can't start now. Undefined when it can. */
export function whyNoRun({ dollars, used, month, next }: Budget, wanted: number): string | undefined {
  if (dollars === null) return "Stockroom has not set a monthly budget for your company yet, so no run can start. Ask Stockroom to do it.";
  // A sum of floats can be a hair too large.
  if (used + wanted <= dollars + 1e-9) return undefined;
  return `Your company's budget for ${month} is reached: ${usd(used)} of ${usd(dollars)} is used or set aside, and this run may need ${usd(wanted)}. No new run starts before ${next}, unless Stockroom raises the budget.`;
}

/**
 * One start: `write` gets the reason why it may not run, or undefined. What it writes and the sum that allowed it are one transaction.
 * While Stockroom holds the company it throws OnHold, and nothing is written. `begun`: a part of a run that has begun, which goes to its end.
 */
export const withBudget = <T>(actor: Actor, wanted: number, write: (q: Query, refused: string | undefined) => Promise<T>, { begun = false } = {}): Promise<T> =>
  forBudget(actor, async (q) => {
    // One start at a time for each company. The next one waits here, and then sees this one's row.
    await oneAtATime(q, actor.orgId);
    if (!begun && (await holdIn(q, actor.orgId))) throw new OnHold();
    return write(q, whyNoRun(await read(q, actor.orgId), wanted));
  });

export const budgetOf = (actor: Actor): Promise<Budget> => forBudget(actor, (q) => read(q, actor.orgId));
