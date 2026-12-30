import { heldShare, verdictsAfter } from "./actions.ts";
import { symptomsIn, type Seen, type Symptom } from "./alert-rules.ts";
import { budgetOf } from "./budget.ts";
import { allCompanies, type Company } from "./companies.ts";
import { forService, SERVICE, type Query } from "./db.ts";
import { morningsIn } from "./dispatches.ts";
import { fileArrivals } from "./files.ts";
import { holdIn } from "./holds.ts";
import { HostError } from "./host.ts";
import { finishedBy, runFacts } from "./payments.ts";
import { answersIn } from "./questions.ts";
import { arrivalsIn, inboxFacts } from "./queue.ts";
import { reviewedIn } from "./quality.ts";
import { budgetLeft, businessMinutes, countMornings, countTimed, FEWEST_TO_JUDGE, PROMISES, WINDOW_DAYS, type Measured, type Timed } from "./service-levels.ts";

// The slo job. Every five minutes it measures the service levels of each company from its inbox and its case record, keeps
// the result, and tells the pager what a customer would feel. It measures one company at a time, in that company's own
// scope, so a problem of one company can never be written down as another's. It starts nothing and stops nothing.

/** An alert ends when its symptom has not been seen for this long. One that comes and goes pages once. */
const GONE_MINUTES = 9;
const DAY = 86_400_000;

interface Facts {
  levels: Measured[];
  seen: Seen[];
  judged: Symptom[];
}
async function factsOf(company: Company, now: Date): Promise<Facts> {
  const orgId = company.org_id;
  const promise = PROMISES[company.plan];
  const since = new Date(now.getTime() - WINDOW_DAYS * DAY);
  const own = await forService(orgId, async (q) => {
    const answers = await answersIn(q, orgId, since);
    const finished = await finishedBy(q, orgId, answers.map((a) => a.id));
    return {
      arrivals: [...(await arrivalsIn(q, orgId, since)), ...(await fileArrivals(q, orgId, since))],
      answers: answers.map((a) => ({ ...a, done: finished.get(a.id) ?? null })),
      mornings: await morningsIn(q, orgId, since),
      reviewed: await reviewedIn(q, orgId, since),
      inbox: await inboxFacts(q, orgId),
      runs: await runFacts(q, orgId),
      hold: await holdIn(q, orgId),
      pause: (await q<{ since: Date; next_at: Date | null }>("SELECT since,next_at FROM pauses WHERE org_id=$1", [orgId]))[0],
    };
  });
  const budget = await budgetOf({ orgId, userId: SERVICE });

  const business = (from: Date, to: Date) => businessMinutes(from, to, company.time_zone);
  const clock = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 60_000;
  const { targets } = promise;
  const levels: Measured[] = [
    { level: "first_time_right", target: targets.first_time_right, met: own.reviewed.right, of: own.reviewed.of, waiting: 0, late: 0 },
    { level: "morning_report", target: targets.morning_report, ...countMornings(own.mornings.reports, { first: own.mornings.first, now, since, morning: company.morning, timeZone: company.time_zone }) },
  ];
  let cases: Parameters<typeof symptomsIn>[0]["cases"];
  try {
    const held = await heldShare(orgId);
    // The portal can't read the case record. The action layer looks up when each arrival and each answer had its verdict.
    const open = own.answers.filter((a) => a.done === null);
    const wanted = [...own.arrivals.flatMap((a) => (a.document === null ? [] : [{ id: a.id, document: a.document, since: a.from }])), ...open.map((a) => ({ id: a.id, document: a.document, since: a.from }))];
    const found = new Map((await verdictsAfter(orgId, wanted)).map((v) => [v.id, v]));
    const timed = (id: string, document: string, from: Date): Timed[] => {
      const verdict = found.get(id);
      // Settled in another way before any run came: nobody waits for a verdict any more.
      return verdict?.at || verdict?.open ? [{ document, from, done: verdict.at ? new Date(verdict.at) : null }] : [];
    };
    const triage = countTimed(own.arrivals.flatMap((a) => (a.document === null ? [{ document: a.id, from: a.from, done: null }] : timed(a.id, a.document, a.from))), promise.triageHours * 60, now, business);
    const answer = countTimed(own.answers.flatMap((a) => (a.done ? [{ document: a.document, from: a.from, done: a.done }] : timed(a.id, a.document, a.from))), promise.answerMinutes, now, clock);
    levels.unshift({ level: "triage", target: targets.triage, ...triage, late: triage.late.length }, { level: "answer", target: targets.answer, ...answer, late: answer.late.length });
    const missed = levels.filter((m) => m.of >= FEWEST_TO_JUDGE && budgetLeft(m) < -1e-9).map((m) => m.level);
    cases = { lateTriage: triage.late, lateAnswers: answer.late, missed, held };
  } catch (error) {
    // The two levels keep their last numbers, and the page shows how old they are. What the portal knows itself is told all the same.
    if (!(error instanceof HostError)) throw error;
    console.error(JSON.stringify({ slo: "the case record did not answer", tenant: orgId, status: error.status }));
  }
  const pause = own.pause ? { since: own.pause.since, decides: own.pause.next_at === null } : null;
  const { failed, undelivered, ...runs } = own.runs;
  return { levels, ...symptomsIn({ now, page: `/service/${company.service_ref}`, hold: own.hold?.since ?? null, inbox: own.inbox, pause, failedRun: failed, runs, undelivered, budget, cases }) };
}

async function keep(q: Query, company: Company, { levels, seen, judged }: Facts, since: Date): Promise<void> {
  for (const m of levels)
    await q(
      `INSERT INTO slo_results(level,plan,target,met,of,waiting,late,since) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(org_id,level,day) DO UPDATE SET plan=excluded.plan,target=excluded.target,met=excluded.met,of=excluded.of,waiting=excluded.waiting,late=excluded.late,since=excluded.since,measured_at=now()`,
      [m.level, company.plan, m.target, m.met, m.of, m.waiting, m.late, since],
    );
  // An open alert of the same problem is the same row, so it is told once.
  for (const s of seen)
    await q(
      "INSERT INTO alerts(id,symptom,urgency,words,link,runbook) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(org_id,symptom) WHERE closed_at IS NULL DO UPDATE SET words=excluded.words,link=excluded.link,last_seen_at=now()",
      [crypto.randomUUID(), s.symptom, s.urgency, s.words, s.link, s.runbook],
    );
  await q("UPDATE alerts SET closed_at=now() WHERE org_id=$1 AND closed_at IS NULL AND symptom=ANY($2) AND symptom<>ALL($3) AND last_seen_at<now()-make_interval(mins=>$4)", [company.org_id, judged, seen.map((s) => s.symptom), GONE_MINUTES]);
}

type Page = Seen & { id: string };
/** The pager is a stand-in: one line in the log. A real one would be called here. It gets no name and no sentence of anybody. */
const pager = (orgId: string, { id, symptom, urgency, words, link, runbook }: Page) => console.log(JSON.stringify({ pager: urgency, alert: id, tenant: orgId, symptom, words, link, runbook }));
/** Tells what nobody has told yet. A crash between the two tells it a second time, and never not at all. */
async function tellPager(orgId: string): Promise<void> {
  const untold = await forService(orgId, (q) => q<Page & Record<string, unknown>>("SELECT id,symptom,urgency,words,link,runbook FROM alerts WHERE org_id=$1 AND paged_at IS NULL ORDER BY opened_at", [orgId]));
  for (const alert of untold) {
    pager(orgId, alert);
    await forService(orgId, (q) => q("UPDATE alerts SET paged_at=now() WHERE id=$1", [alert.id]));
  }
}

/** One company's trouble never stops the measurement of the next one. */
export async function measureAll(now: Date): Promise<void> {
  const since = new Date(now.getTime() - WINDOW_DAYS * DAY);
  for (const company of await allCompanies()) {
    try {
      const facts = await factsOf(company, now);
      await forService(company.org_id, (q) => keep(q, company, facts, since));
      await tellPager(company.org_id);
    } catch (error) {
      console.error(JSON.stringify({ slo: "not measured", tenant: company.org_id, error: error instanceof Error ? error.name : "unknown" }));
    }
  }
}
