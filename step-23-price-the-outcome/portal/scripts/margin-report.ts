import type { CompanyCost } from "./cost-report.ts";
import { line, percent, PARTS } from "./cost-report.ts";

// What Stockroom keeps of one company's bill: the bill, minus the model, the platform and the minutes of its own people.
// It makes the sums and reads nothing. scripts/margin.ts brings the numbers.

/**
 * Claude's working defaults, not yet decided by me, and measured by nobody: the minutes that a reviewer of Stockroom needs. The
 * counts are real. A company's own people are not here: their time costs Stockroom nothing, and `npm run cost` shows it.
 */
export const REVIEW_MINUTES = { sampled: 4, disputed: 10 };
/** Claude's working default, not yet decided by me: what an hour of a reviewer costs Stockroom, in dollars. */
export const REVIEWER_HOUR = 6;
/** An estimate, and no reading of an invoice: what Cloudflare and Neon cost in a month for all companies together, in dollars. */
export const PLATFORM_MONTH = 25;

export interface Bill {
  billable: number;
  bill_cents: number;
  credit_cents: number;
}
export interface MarginInput {
  cost: CompanyCost;
  bill: Bill;
  reviews: { sampled: number; disputed: number };
  /** This company's part of the platform, in dollars. */
  platform: number;
  hour: number;
}
export interface Margin {
  org_id: string;
  closed: number;
  /** All in dollars. */
  billed: number;
  credits: number;
  model: number;
  platform: number;
  people: number;
  minutes: number;
  kept: number;
  /** Null when nothing was billed after the credits: a share of nothing is no number. */
  share: number | null;
  stand_in: boolean;
}
export function marginOf({ cost, bill, reviews, platform, hour }: MarginInput): Margin {
  const [billed, credits] = [bill.bill_cents / 100, bill.credit_cents / 100];
  const minutes = reviews.sampled * REVIEW_MINUTES.sampled + reviews.disputed * REVIEW_MINUTES.disputed;
  const people = (minutes / 60) * hour;
  const income = billed - credits;
  const kept = income - cost.dollars - platform - people;
  return { org_id: cost.org_id, closed: bill.billable, billed, credits, model: cost.dollars, platform, people, minutes, kept, share: income > 0 ? kept / income : null, stand_in: cost.stand_in };
}

const usd = (dollars: number) => `${dollars < 0 ? "-" : ""}$${Math.abs(dollars).toFixed(2)}`;
const shareOf = (share: number | null) => (share === null ? "no income" : `${(share * 100).toFixed(1)}%`);
/** What one company says about the price, in one sentence. */
export const verdictOf = ({ share }: Margin, target: number) => (share === null ? "nothing was earned" : share >= target ? "the target is reached" : share < 0 ? "**we pay for this company**" : "below the target");

export interface MarginReport {
  month: string;
  /** The month is not over, so the minimum is whole and the costs are not. */
  open: boolean;
  target: number;
  margins: Margin[];
  costs: CompanyCost[];
  hour: number;
  platformMonth: number;
}
export function marginReport({ month, open, target, margins, costs, hour, platformMonth }: MarginReport): string {
  return [
    `# What Stockroom keeps, ${month}`,
    "",
    ...(margins.some((m) => m.stand_in) ? ["> **A stand-in answered, not a model.** This shows that the sums work. No margin in it is real, and none may be quoted.", ""] : []),
    ...(open ? ["> **The month is not over.** The bill has the whole monthly minimum already, and the costs still grow. So the margin looks better than it will be.", ""] : []),
    `The target is ${percent(target, 1)} of the bill after credits.`,
    "",
    line(["Company", "Closed", "Billed", "Credits", "Model", "Platform", "Our people", "Kept", "Margin", "Verdict"]),
    line(Array(10).fill("---")),
    ...margins.map((m) => line([m.org_id, m.closed, usd(m.billed), usd(m.credits), usd(m.model), usd(m.platform), `${usd(m.people)} (${m.minutes} min)`, usd(m.kept), shareOf(m.share), verdictOf(m, target)])),
    "",
    "## Where the model's money goes",
    "",
    line(["Company", ...PARTS]),
    line(Array(PARTS.length + 1).fill("---")),
    ...costs.map((c) => line([c.org_id, ...PARTS.map((part) => usd(c.parts[part].dollars))])),
    "",
    "## How to read this",
    "",
    "- **Billed** and **Credits** come from the action layer: confirmed payments, and what was given back. PRICING.md has the rule.",
    "- **Model** comes from the traces, with the dreams and the regression runs of the company's lessons.",
    `- **Platform** is an estimate: ${usd(platformMonth)} a month for Cloudflare and Neon, in equal parts for every company. Take the number from your own invoices with \`--platform\`.`,
    `- **Our people** are the reviews in this month, times a guess of ${REVIEW_MINUTES.sampled} minutes for a sampled one and ${REVIEW_MINUTES.disputed} for a disputed one, at ${usd(hour)} an hour. Set the hour with \`--hour\`.`,
    "- **Not counted**, because nothing records it: the time for incidents, for sales and for setting up a company, and Stripe's own fees.",
    "",
  ].join("\n");
}
