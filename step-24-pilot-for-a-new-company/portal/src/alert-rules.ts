import type { Budget } from "./budget.ts";
import type { Level, Timed } from "./service-levels.ts";

// Which symptoms a company's customer would feel now. SERVICE.md says who is told and how fast. It reads no database.
// Step 22's design call. Claude's working defaults, not yet decided by me.

export type Symptom = "inbox_growing" | "case_silent" | "answer_waiting" | "worker_stopped" | "holds_rising" | "errors_rising" | "dead_letters" | "budget_near" | "level_missed" | "hold_long";
/** page: the person on duty, at once. day: the service desk, on the same working day. */
export type Urgency = "page" | "day";
export interface Seen {
  symptom: Symptom;
  urgency: Urgency;
  words: string;
  link: string;
  runbook: string;
}

/** An event waits this long before anybody is told. The clock comes by every 15 minutes, so twice that is no accident. */
export const INBOX_MINUTES = 30;
/** The first new run after a fault comes after 15 minutes. When that one has not helped either, somebody looks. */
export const STOPPED_MINUTES = 20;
/** A hold that is as long as a morning may have been forgotten. */
export const HOLD_HOURS = 4;
/** The share must rise by so much against the week before, and one day needs so many of each. */
export const RISE = 0.2;
export const FEWEST_VERDICTS = 10;
export const FEWEST_RUNS = 5;
export const BUDGET_NEAR = 0.8;

export interface Share {
  hits: number;
  of: number;
}
export interface Facts {
  now: Date;
  /** The company's page for Stockroom. */
  page: string;
  /** Since when Stockroom holds the company. */
  hold: Date | null;
  inbox: { waiting: number; oldest: Date | null };
  pause: { since: Date; decides: boolean } | null;
  /** The newest payment run that a fault ended. */
  failedRun: string | null;
  runs: { day: Share; before: Share };
  /** Events that no run will come for, and that no later run has made up for. */
  undelivered: number;
  budget: Budget;
  /** Undefined when the case record did not answer. Then nothing is said about these, and an open alert stays open. */
  cases: { lateTriage: Timed[]; lateAnswers: Timed[]; held: { day: Share; before: Share }; missed: Level[] } | undefined;
}

const minutes = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / 60_000);
const percent = ({ hits, of }: Share) => `${Math.round((hits / of) * 100)}%`;
/** Without enough in the week before there is nothing to compare with, such as in a company's first days. */
const rises = ({ day, before }: { day: Share; before: Share }, fewest: number) => day.of >= fewest && before.of >= fewest && day.hits / day.of - before.hits / before.of >= RISE;
/** A file that is no record yet has no case, only its own page. */
const caseLink = (document: string) => (document.startsWith("file:") ? `/files/${document.slice("file:".length)}` : `/cases/${encodeURIComponent(document)}`);

/** `judged` are the symptoms that were looked for. One of them that is not in `seen` is over. */
export function symptomsIn(f: Facts): { seen: Seen[]; judged: Symptom[] } {
  const seen: Seen[] = [];
  const judged: Symptom[] = [];
  const look = (symptom: Symptom, urgency: Urgency, runbook: string, there: boolean, words: () => string, link: () => string = () => f.page) => {
    judged.push(symptom);
    if (there) seen.push({ symptom, urgency, words: words(), link: link(), runbook: `RUNBOOK.md#${runbook}` });
  };
  look("hold_long", "page", "a-company-on-hold", f.hold !== null && minutes(f.hold, f.now) >= HOLD_HOURS * 60, () => `The company has been on hold for ${Math.floor(minutes(f.hold!, f.now) / 60)} hours.`);
  const { dollars, used, month } = f.budget;
  look("budget_near", "day", "a-company-near-its-budget", dollars !== null && used >= dollars * BUDGET_NEAR, () => `$${used.toFixed(2)} of the $${dollars!.toFixed(2)} for ${month} is used or set aside. At the end of it no run starts.`);
  if (f.cases) look("level_missed", "day", "a-missed-service-level", f.cases.missed.length > 0, () => `The error budget is used up for: ${f.cases!.missed.map((l) => l.replaceAll("_", " ")).join(", ")}.`);
  // Everything below is what a hold does on purpose. The person who holds the company knows it already.
  if (f.hold) return { seen, judged };

  const { waiting, oldest } = f.inbox;
  look("inbox_growing", "page", "an-inbox-that-grows", oldest !== null && minutes(oldest, f.now) >= INBOX_MINUTES, () => `${waiting} events wait in the inbox, the oldest for ${minutes(oldest!, f.now)} minutes.`);
  const run = () => (f.failedRun ? `/payment-runs/${f.failedRun}` : f.page);
  look("worker_stopped", "page", "what-the-system-does-by-itself", f.pause !== null && (f.pause.decides || minutes(f.pause.since, f.now) >= STOPPED_MINUTES), () => `A fault has stopped the worker for ${minutes(f.pause!.since, f.now)} minutes.${f.pause!.decides ? " It does not try again by itself: a manager of the company must decide." : ""}`, run);
  look("dead_letters", "page", "an-event-that-no-run-came-for", f.undelivered > 0, () => `${f.undelivered} events were given up after the last try, and no later run has done their work.`, run);
  look("errors_rising", "page", "each-fault", rises(f.runs, FEWEST_RUNS), () => `A fault ended ${percent(f.runs.day)} of ${f.runs.day.of} payment runs in the last day.`, run);
  if (!f.cases) return { seen, judged };
  const { lateTriage, lateAnswers, held } = f.cases;
  look("case_silent", "page", "a-case-without-a-verdict", lateTriage.length > 0, () => `${lateTriage.length} invoices are over their time without a verdict, the oldest since ${lateTriage[0]!.from.toISOString().slice(0, 16)}Z.`, () => caseLink(lateTriage[0]!.document));
  look("answer_waiting", "page", "an-answer-that-nobody-used", lateAnswers.length > 0, () => `${lateAnswers.length} answers of clerks are over their time and have changed nothing yet.`, () => caseLink(lateAnswers[0]!.document));
  look("holds_rising", "day", "more-invoices-held-than-usual", rises(held, FEWEST_VERDICTS), () => `${percent(held.day)} of ${held.day.of} invoices were held for a person in the last day, against ${percent(held.before)} in the week before.`);
  return { seen, judged };
}
