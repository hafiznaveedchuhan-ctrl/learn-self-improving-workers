import { wallClock } from "./clock.ts";

// The service levels that Stockroom promises, and how each is counted. SERVICE.md explains them in words. It reads no
// database, so a script and a test count exactly as the job does.
// Step 22's design call. Claude's working defaults, not yet decided by me.

export const LEVELS = ["triage", "answer", "first_time_right", "morning_report"] as const;
export type Level = (typeof LEVELS)[number];
export const PLANS = ["standard", "priority"] as const;
export type Plan = (typeof PLANS)[number];
interface Promise_ {
  /** The share that must be met. What is left over is the error budget. */
  targets: Record<Level, number>;
  /** Business hours from an invoice's arrival to its verdict. */
  triageHours: number;
  /** Minutes by the clock from a clerk's answer to the run that has used it. */
  answerMinutes: number;
}
export const PROMISES: Record<Plan, Promise_> = {
  standard: { targets: { triage: 0.95, answer: 0.95, first_time_right: 0.9, morning_report: 0.99 }, triageHours: 4, answerMinutes: 30 },
  priority: { targets: { triage: 0.98, answer: 0.98, first_time_right: 0.9, morning_report: 0.99 }, triageHours: 2, answerMinutes: 15 },
};
/** Each level looks back so many days. */
export const WINDOW_DAYS = 28;
/** The report is there this long after the company's own morning time: at 09:00 when the morning is 07:00. */
export const REPORT_WITHIN_MINUTES = 120;
/** Business hours: Monday to Friday, by the company's own clock. */
export const BUSINESS = { days: [1, 2, 3, 4, 5], from: 9 * 60, to: 17 * 60 };
/** With fewer than this a missed level is no alert: one case would decide it. The page shows the numbers in any case. */
export const FEWEST_TO_JUDGE = 20;

const DAY = 86_400_000;
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY;
/** The business minutes since the Monday of 1970-01-05 until this moment, by the company's own clock. */
function businessClock(at: Date, timeZone: string): number {
  const { date, minutes } = wallClock(at, timeZone);
  const day = dayNumber(date) - 4;
  const [weeks, weekday] = [Math.floor(day / 7), (((day % 7) + 7) % 7) + 1];
  const long = BUSINESS.to - BUSINESS.from;
  const today = BUSINESS.days.includes(weekday) ? Math.min(Math.max(minutes - BUSINESS.from, 0), long) : 0;
  return (weeks * BUSINESS.days.length + BUSINESS.days.filter((d) => d < weekday).length) * long + today;
}
export const businessMinutes = (from: Date, to: Date, timeZone: string): number => Math.max(0, businessClock(to, timeZone) - businessClock(from, timeZone));

export interface Measured {
  level: Level;
  target: number;
  met: number;
  of: number;
  /** Not done yet, and not late. */
  waiting: number;
  /** Late, and still not done. It counts as missed already. */
  late: number;
}
/** What the error budget still has, in cases. Below zero the level is missed. */
export const budgetLeft = ({ met, of, target }: Pick<Measured, "met" | "of" | "target">): number => of * (1 - target) - (of - met);
export type Standing = "nothing to measure yet" | "met" | "missed";
// A sum of floats can be a hair too small.
export const standing = (m: Pick<Measured, "met" | "of" | "target">): Standing => (m.of === 0 ? "nothing to measure yet" : budgetLeft(m) >= -1e-9 ? "met" : "missed");

export interface Timed {
  /** What is waited for: a document, or a file that is no record yet. */
  document: string;
  from: Date;
  /** Null while it is not done. */
  done: Date | null;
}
export interface Counted {
  met: number;
  of: number;
  waiting: number;
  late: Timed[];
}
/** `took` gives the minutes between two moments: business minutes, or minutes by the clock. */
export function countTimed(all: readonly Timed[], limit: number, now: Date, took: (from: Date, to: Date) => number): Counted {
  const done = all.filter((t) => t.done !== null);
  const met = done.filter((t) => took(t.from, t.done!) <= limit).length;
  const late = all.filter((t) => t.done === null && took(t.from, now) > limit).sort((a, b) => a.from.getTime() - b.from.getTime());
  return { met, of: done.length + late.length, waiting: all.length - done.length - late.length, late };
}

/**
 * Every day has a report, from the company's first morning on. The days come from the calendar and not from the inbox: a
 * morning that the clock never rang for is a missed one. Today counts as soon as its time is up or its report is there.
 */
export function countMornings(reports: ReadonlyMap<string, Date>, { first, now, since, morning, timeZone }: { first: string | null; now: Date; since: Date; morning: string; timeZone: string }): Omit<Counted, "late"> & { late: number } {
  if (!first) return { met: 0, of: 0, waiting: 0, late: 0 };
  const [hour = 0, minute = 0] = morning.split(":").map(Number);
  const due = hour * 60 + minute + REPORT_WITHIN_MINUTES;
  const today = wallClock(now, timeZone);
  const count = { met: 0, of: 0, waiting: 0, late: 0 };
  for (let day = Math.max(dayNumber(first), dayNumber(wallClock(since, timeZone).date) + 1); day <= dayNumber(today.date); day++) {
    const date = new Date(day * DAY).toISOString().slice(0, 10);
    const report = reports.get(date);
    const [over, at] = [date !== today.date || today.minutes > due, report && wallClock(report, timeZone)];
    if (!at && !over) {
      count.waiting++;
      continue;
    }
    count.of++;
    if (at && at.date === date && at.minutes <= due) count.met++;
    else if (!at) count.late++;
  }
  return count;
}
