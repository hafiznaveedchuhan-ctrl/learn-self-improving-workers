import type { Touches } from "./cost-data.ts";
import { line, MINUTES, rightOf, usd, type CompanyCost } from "./cost-report.ts";

// Did learning pay for itself? It compares some weeks with the memory frozen and as many weeks with dreams and promotion on.

/** Claude's working default, not yet decided by me: what an hour of a clerk costs, in dollars. It decides the answer, so the report names it. */
export const CLERK_DOLLARS_AN_HOUR = 3;

export interface Period {
  /** Such as "Memory frozen at version 1". */
  name: string;
  weeks: number;
  companies: CompanyCost[];
}
export interface Learning {
  /** What learning itself cost: dreams and regression runs. */
  spent: number;
  /** What the same number of closed invoices would have cost before, less what they cost now, without the price of learning. Negative when they cost more. */
  work: number;
  /** Clerks' time that was not needed any more, in minutes and in dollars. */
  minutes: number;
  time: number;
  paid: boolean;
}
interface Sum {
  closed: number;
  dollars: number;
  learning: number;
  settled: CompanyCost["settled"];
  minutes: number;
  people: Touches;
}
const learningIn = ({ parts }: CompanyCost) => parts.dream.dollars + parts.regression.dollars;
const add = (all: readonly CompanyCost[]): Sum =>
  all.reduce<Sum>((s, c) => ({
    closed: s.closed + c.closed, dollars: s.dollars + c.dollars, learning: s.learning + learningIn(c), minutes: s.minutes + c.minutes,
    settled: { documents: s.settled.documents + c.settled.documents, right: s.settled.right + c.settled.right },
    people: Object.fromEntries(Object.entries(s.people).map(([what, n]) => [what, n + c.people[what as keyof Touches]])) as unknown as Touches,
  }), { closed: 0, dollars: 0, learning: 0, minutes: 0, settled: { documents: 0, right: 0 }, people: { answer: 0, explanation: 0, rejection: 0, correction: 0, field: 0 } });

/** Undefined when a period closed nothing: then there is nothing to compare. */
export function learningOf(before: readonly CompanyCost[], after: readonly CompanyCost[]): Learning | undefined {
  const [b, a] = [add(before), add(after)];
  if (b.closed === 0 || a.closed === 0) return undefined;
  const work = ((b.dollars - b.learning) / b.closed) * a.closed - (a.dollars - a.learning);
  const minutes = (b.minutes / b.closed) * a.closed - a.minutes;
  const time = (minutes / 60) * CLERK_DOLLARS_AN_HOUR;
  return { spent: a.learning, work, minutes, time, paid: work + time > a.learning };
}

const signed = (dollars: number) => `${dollars < 0 ? "-" : ""}${usd(Math.abs(dollars))}`;
/** The answer in plain words, from the numbers alone. */
export function verdict(learning: Learning | undefined): string {
  if (!learning) return "**It can't be said.** One of the two periods closed no invoice.";
  const { spent, work, minutes, time, paid } = learning;
  const kept = `The same work ${work < 0 ? `cost ${usd(-work)} more` : `cost ${usd(work)} less`} in model calls, and people needed ${Math.abs(minutes).toFixed(1)} minutes ${minutes < 0 ? "more" : "less"}, worth ${signed(time)} at $${CLERK_DOLLARS_AN_HOUR} an hour.`;
  if (spent === 0) return `**Nothing was spent on learning here,** so there is nothing to pay back. ${kept}`;
  return `**${paid ? "Yes" : "No"}, learning ${paid ? "paid" : "did not pay"} for itself in these weeks.** Dreams and regression runs cost ${usd(spent)}. ${kept} Together that is ${signed(work + time)}. ${
    paid ? (work >= spent ? "The model calls alone pay for it." : "It is people's time that pays for it, and not the model calls.")
    : work + time > 0 ? "Learning costs something each week, and a lesson pays back only as often as its case comes. With more invoices, or over more weeks, the same lessons could pay." : "What was learned saved nothing here."}`;
}

export interface LearningInput {
  before: Period;
  after: Period;
  standIn: boolean;
  /** What a reader must know about how these weeks were made. */
  notes: readonly string[];
}
export function learningReport({ before, after, standIn, notes }: LearningInput): string {
  const periods = [before, after];
  const cells = (name: string, period: string, weeks: number, companies: readonly CompanyCost[]) => {
    const s = add(companies);
    return line([name, period, s.closed, usd(s.dollars), s.closed === 0 ? "nothing closed" : usd(s.dollars / s.closed), usd(s.learning), rightOf(s.settled), (s.minutes / weeks).toFixed(1)]);
  };
  const orgs = [...new Set(periods.flatMap((p) => p.companies.map((c) => c.org_id)))];
  const of = (p: Period, org: string) => p.companies.filter((c) => c.org_id === org);
  return [
    "# Does learning pay for itself?",
    "",
    ...(standIn ? ["> **A stand-in answered, not a model, and the work was made up.** Tokens are guessed from the length of the texts. This shows that the report works, and nothing about a real worker.", ""] : []),
    verdict(learningOf(before.companies, after.companies)),
    "",
    line(["Company", "Weeks", "Closed", "Cost", "Cost for each closed invoice", "Of the cost, for learning", "Right the first time", "Minutes of people a week"]),
    line(Array(8).fill("---")),
    ...orgs.flatMap((org) => periods.map((p) => cells(org, p.name, p.weeks, of(p, org)))),
    ...periods.map((p) => cells("Both", p.name, p.weeks, p.companies)),
    "",
    "The cost is that of every run, file, dream and regression run of the period, over the invoices that accounting confirmed in it.",
    "",
    "## Each company",
    "",
    ...orgs.map((org) => `- **${org}:** ${verdict(learningOf(of(before, org), of(after, org))).replaceAll("**", "")}`),
    "",
    "## What people did",
    "",
    line(["Period", ...Object.keys(MINUTES)]),
    line(Array(Object.keys(MINUTES).length + 1).fill("---")),
    ...periods.map((p) => line([p.name, ...Object.values(add(p.companies).people)])),
    line(["Minutes for each, assumed", ...Object.values(MINUTES)]),
    "",
    "## How to read this",
    "",
    "- The counts are from the case record. **The minutes for each and the price of an hour are guesses that nobody has measured,** and they can decide the answer.",
    "- A document is **right the first time** when no person had to answer, explain, reject, correct or confirm anything about it. A plain yes of a manager doesn't count against it: every payment needs one.",
    "- Few invoices say little. A difference of one or two documents can be chance.",
    ...notes.map((n) => `- ${n}`),
    "",
  ].join("\n");
}
