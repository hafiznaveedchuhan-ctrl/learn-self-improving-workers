import { env } from "cloudflare:workers";
import { inDrill } from "../../shared/src/faults.ts";
import { leftLyingSeconds } from "../../shared/src/on-fault.ts";
import { allCompanies, type Company } from "./companies.ts";
import { DREAM_FROM_HOUR, DREAM_WEEKDAY, EVENT_MEMORY_DAYS, MONTH_END_UNTIL_DAY, MORNING_LASTS_HOURS, REVIEW_FROM_HOUR, REVIEW_WEEKDAY } from "./config.ts";
import { forActor, forClock, SERVICE } from "./db.ts";
import { endLostDreams } from "./dreams.ts";
import { lookAfter, recoverDue } from "./payment-run.ts";
import { openPayments } from "./payments.ts";
import { checkOpenLessons, checkPolicies } from "./promotions.ts";
import { beginSample, startSamples } from "./review-sample.ts";
import { tellAgain } from "./reviews.ts";
import { watchLessons } from "./watch.ts";
import { queueCheck, queueEvent, rememberEvent } from "./queue.ts";

/** The date and the minutes since midnight that a clock on this company's wall shows. */
export function wallClock(at: Date, timeZone: string): { date: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** The day whose morning has come and is not over yet, by the company's own clock. */
export function morningOf(at: Date, company: Pick<Company, "time_zone" | "morning">): string | undefined {
  const { date, minutes } = wallClock(at, company.time_zone);
  const [hour = 0, minute = 0] = company.morning.split(":").map(Number);
  const late = minutes - (hour * 60 + minute);
  return late >= 0 && late < MORNING_LASTS_HOURS * 60 ? date : undefined;
}

/** The date when this weekday has come at this company, from this hour on. */
function weekdayOf(at: Date, timeZone: string, day: string, hour: number): string | undefined {
  const { date, minutes } = wallClock(at, timeZone);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(at);
  return weekday === day && minutes >= hour * 60 ? date : undefined;
}
/** The day of the weekly dream, and the day of the weekly sample for the review desk. */
export const dreamDayOf = (at: Date, timeZone: string) => weekdayOf(at, timeZone, DREAM_WEEKDAY, DREAM_FROM_HOUR);
export const reviewDayOf = (at: Date, timeZone: string) => weekdayOf(at, timeZone, REVIEW_WEEKDAY, REVIEW_FROM_HOUR);

/** The month-end job that is due now, by the company's own clock. */
export function monthEndOf(at: Date, timeZone: string): string {
  const [year = 0, month = 0, day = 0] = wallClock(at, timeZone).date.split("-").map(Number);
  // Months count from 0 here, so the month before January is December of the last year.
  const due = new Date(Date.UTC(year, month - 1 - (day <= MONTH_END_UNTIL_DAY ? 1 : 0), 1));
  return `month-end-${due.toISOString().slice(0, 7)}`;
}

const problem = (what: string, orgId: string, error: unknown) => console.error(JSON.stringify({ clock: what, tenant: orgId, error: error instanceof Error ? error.name : "unknown" }));

/** Every 15 minutes. One company's trouble never stops the next one's morning. */
export async function onClock(at: Date): Promise<void> {
  for (const company of await allCompanies()) {
    try {
      const actor = { orgId: company.org_id, userId: company.morning_user ?? SERVICE };
      const day = morningOf(at, company);
      // The day is in the key, so the morning's later clocks find it remembered.
      const event = { key: `morning:${day}`, trigger: `schedule, ${company.morning.slice(0, 5)} ${company.time_zone}`, requestId: crypto.randomUUID() };
      if (day && (await rememberEvent(actor, event))) await queueEvent(actor, event.key, event.requestId);
      // A dream is the worker's own, whoever's sign-in the morning uses. Its day is in the key, so each week has one.
      const [worker, week] = [{ orgId: company.org_id, userId: SERVICE }, dreamDayOf(at, company.time_zone)];
      const dream = { key: `dream:${week}`, trigger: "weekly", requestId: crypto.randomUUID() };
      if (week && (await rememberEvent(worker, dream))) await queueEvent(worker, dream.key, dream.requestId);
      // Not the worker's work and no run, so it goes past the inbox and the budget.
      const monday = reviewDayOf(at, company.time_zone);
      if (monday) await beginSample(company.org_id, monday);
      await forActor(actor, (q) => q("DELETE FROM inbox_events WHERE org_id=$1 AND received_at<now()-make_interval(days=>$2)", [company.org_id, EVENT_MEMORY_DAYS]));
    } catch (error) {
      problem("morning", company.org_id, error);
    }
  }
  // What was left lying: an event that never reached the queue or waited for the end of a pause, and a run that nobody looks at any more.
  const events = await forClock((q) => q<{ org_id: string; run_as: string; event_key: string; request_id: string }>("SELECT org_id,run_as,event_key,request_id FROM inbox_events WHERE queued_at IS NULL AND received_at<now()-interval '1 minute' AND (event_key LIKE 'dream:%' OR org_id NOT IN (SELECT org_id FROM pauses))"));
  for (const e of events) await queueEvent({ orgId: e.org_id, userId: e.run_as }, e.event_key, e.request_id).catch((error: unknown) => problem("event", e.org_id, error));
  const runs = await forClock((q) => q<{ id: string; org_id: string; user_id: string; event_key: string | null; request_id: string | null }>("SELECT id,org_id,user_id,event_key,request_id FROM runs WHERE status IN ('starting','running') AND started_at<now()-interval '15 minutes'"));
  for (const r of runs) await queueCheck({ orgId: r.org_id, userId: r.user_id }, { id: r.id, requestId: r.request_id ?? crypto.randomUUID(), caseId: r.event_key ?? r.id }).catch((error: unknown) => problem("run", r.org_id, error));
  for (const { org_id, ...run } of await openPayments(leftLyingSeconds(inDrill(env.FAULTS)))) await lookAfter({ orgId: org_id, userId: run.user_id }, run).catch((error: unknown) => problem("payment run", org_id, error));
  await endLostDreams((orgId, error) => problem("dream", orgId, error));
  for (const work of [checkOpenLessons, checkPolicies, watchLessons]) await work((orgId, error) => problem("lesson", orgId, error));
  await startSamples(at, (orgId, error) => problem("review sample", orgId, error));
  await tellAgain((orgId, error) => problem("finding", orgId, error));
  await recoverDue((orgId, error) => problem("recovery", orgId, error));
}
