import { billingBetween, type Billing } from "./actions.ts";
import type { Who } from "./auth.ts";
import { wallClock } from "./clock.ts";

// The weekly report of one company: what was closed, held, disputed and credited in a week, and the month's bill so far.
// Every number comes from the action layer's records. The email is a draft: nothing in this repository sends one.

const DAY = 86_400_000;
const dayOf = (at: Date) => at.toISOString().slice(0, 10);
/** The moment when this date begins at this company. Asked twice, because the clocks may change between the guess and the answer. */
export function startOf(date: string, timeZone: string): Date {
  const wanted = Date.parse(`${date}T00:00:00Z`);
  let at = wanted;
  for (const _ of [1, 2]) {
    const wall = wallClock(new Date(at), timeZone);
    at += wanted - (Date.parse(`${wall.date}T00:00:00Z`) + wall.minutes * 60_000);
  }
  return new Date(at);
}
export interface Week {
  /** The Monday and the Sunday, by the company's own clock. */
  from: string;
  to: string;
  since: Date;
  until: Date;
  /** It is not over, so its numbers can still change. */
  open: boolean;
}
/** The week that this moment is in, or so many weeks before it. */
export function weekOf(at: Date, timeZone: string, back = 0): Week {
  const today = Date.parse(`${wallClock(at, timeZone).date}T00:00:00Z`);
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY - back * 7 * DAY;
  const [from, to, next] = [0, 6, 7].map((days) => dayOf(new Date(monday + days * DAY))) as [string, string, string];
  const until = startOf(next, timeZone);
  return { from, to, since: startOf(from, timeZone), until, open: until > at };
}
/** The month of the bill. Stripe counts it in UTC, for every company. */
export const billMonth = (at: Date) => ({ since: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)), until: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)) });

export interface Report {
  company: string;
  week: Week;
  work: Billing;
  /** Such as 2026-12, and what it costs until the end of this week. */
  month: string;
  bill: Billing;
}
export async function reportOf(who: Who, timeZone: string, back: number, at = new Date()): Promise<Report> {
  const week = weekOf(at, timeZone, back);
  const month = billMonth(new Date(Math.min(at.getTime(), week.until.getTime() - 1)));
  const until = new Date(Math.min(month.until.getTime(), week.until.getTime()));
  const [work, bill] = await Promise.all([billingBetween(who, week.since, week.until), billingBetween(who, month.since, until)]);
  return { company: who.company, week, work, month: dayOf(month.since).slice(0, 7), bill };
}

export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
export const closedIn = (work: Billing) => work.closed.filter((c) => !c.void);
/** Two sums that the page and the email must say in the same way. */
export const billWords = ({ month, bill }: Report) =>
  `${bill.billable} closed invoices in ${month} so far: ${dollars(bill.bill_cents)}, which is never less than the monthly minimum.${bill.credit_cents > 0 ? ` Credits given in this time: ${dollars(bill.credit_cents)}.` : ""}`;
export const DISPUTE_WORDS = { open: "waits for Stockroom's review", credited: "Stockroom was wrong, and gives the price back", kept: "the invoice was right" } as const;
export const CREDIT_WORDS = { dispute: "after your dispute", taken_back: "the payment was taken back" } as const;

/** Longer lists make no better email. The page has all of them. */
const MOST = 30;
const list = (rows: string[]) => (rows.length === 0 ? ["  none"] : [...rows.slice(0, MOST).map((r) => `  - ${r}`), ...(rows.length > MOST ? [`  and ${rows.length - MOST} more, on the page`] : [])]);
/** Text on one line, so that nothing in it can look like a part of the email. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
export function emailDraft(report: Report): { subject: string; text: string } {
  const { company, week, work } = report;
  const closed = closedIn(work);
  return {
    subject: `Your invoices from ${week.from} to ${week.to}: ${closed.length} closed, ${work.held.length} held`,
    text: [
      `To the managers of ${company},`,
      "",
      ...(week.open ? ["This week is not over yet, so these numbers can still change.", ""] : []),
      `Closed: ${closed.length}. Your accounting system has confirmed each one.`,
      ...list(closed.map((c) => c.invoice)),
      `Held for your people: ${work.held.length}. A held invoice costs nothing.`,
      ...list(work.held.map((h) => `${h.document}: ${flat(h.why)}`)),
      `Disputed: ${work.disputes.length}.`,
      ...list(work.disputes.map((d) => `${d.invoice}: ${DISPUTE_WORDS[d.status]}${d.answer ? `. ${flat(d.answer)}` : ""}`)),
      `Credited: ${work.credits.length}, ${dollars(work.credit_cents)}.`,
      ...list(work.credits.map((c) => `${c.invoice}: ${dollars(c.cents)}, ${CREDIT_WORDS[c.why]}`)),
      "",
      `The bill: ${billWords(report)}`,
      "",
      "You can check every invoice in the portal, and dispute one that was not right.",
      "Stockroom",
    ].join("\n"),
  };
}
