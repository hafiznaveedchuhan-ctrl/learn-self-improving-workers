import { z } from "zod";
import type { Sources } from "./cost-data.ts";

// The money side of one company's month: the bill from the action layer, and the reviews that Stockroom's people made.

/** The month of the bill, in UTC as Stripe counts it. */
export function monthOf(month: string, now = new Date()): { since: Date; until: Date; open: boolean } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("--month is a year and a month, such as 2026-12.");
  const [year, number] = month.split("-").map(Number) as [number, number];
  const [since, until] = [new Date(Date.UTC(year, number - 1, 1)), new Date(Date.UTC(year, number, 1))];
  if (since > now) throw new Error("This month has not begun.");
  return { since, until, open: until > now };
}
const Money = z.object({ billable: z.number(), bill_cents: z.number(), credit_cents: z.number(), target_margin: z.number() });
export async function moneyOf(orgId: string, since: Date, until: Date, from: Sources): Promise<z.infer<typeof Money> & { reviews: { sampled: number; disputed: number } }> {
  const bill = Money.parse(await from.actions("billing/summary", { org_id: orgId, since, until }));
  const [reviews] = await from.query<{ sampled: number; disputed: number }>("SELECT count(sample)::int AS sampled,(count(*)-count(sample))::int AS disputed FROM reviews WHERE org_id=$1 AND at>=$2 AND at<$3", [orgId, since, until], "approvals");
  return { ...bill, reviews: reviews! };
}
