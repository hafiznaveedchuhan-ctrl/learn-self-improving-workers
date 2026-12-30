import { env } from "cloudflare:workers";
import { MOST_DAYS, type WaitsFor } from "../../shared/src/follow-ups.ts";
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import type { NewEvent } from "./actions.ts";
import { mayAct, namesOf, type Who } from "./auth.ts";
import { ANSWER_DAYS, ANSWERS_A_DOCUMENT } from "./config.ts";
import { forActor, SERVICE, type Actor, type Query } from "./db.ts";
import type { HostEvent } from "./host.ts";
import { queueEvent, rememberIn } from "./queue.ts";

// What the worker needs from a person, and when it looks again by itself. Neither makes anything happen: a timer and an
// answer each put one event into the company's inbox, and the inbox starts a run like for any other event.

/** The run whose verdicts are looked at. */
interface Ended {
  id: string;
  agent_run: string | null;
  about: string | null;
  elsewhere: string[];
}
interface Line {
  document: string;
  result: DocumentResult | null;
}
export interface Timer extends Record<string, unknown> {
  document: string;
  due_at: Date;
  waits_for: WaitsFor;
}

/** The follow-ups of one session, in the transaction that writes its run's row. One that is there already stays as it is. */
export async function keepFollowUps(q: Query, run: string, events: HostEvent[]): Promise<void> {
  for (const e of events)
    if (e.type === "follow_up.set") await q("INSERT INTO follow_ups(run,seq,document,set_at,due_at,waits_for) VALUES($1,$2,$3,$4,$4::timestamptz+make_interval(days=>$5),$6) ON CONFLICT DO NOTHING", [run, e.seq, e.document, e.time, e.in_days, e.waits_for]);
}

/** The follow-ups of a session that still count. A case that the worker has put off for too long goes to a person instead. */
const countingIn = (q: Query, orgId: string, run: string) =>
  q<Timer>(
    `SELECT document,due_at,waits_for FROM follow_ups f WHERE org_id=$1 AND run=$2 AND NOT EXISTS(SELECT FROM follow_ups o WHERE o.org_id=$1 AND o.document=f.document
      AND o.set_at<=f.set_at-make_interval(days=>$3) AND o.set_at>f.set_at-make_interval(days=>2*$3)
      AND o.set_at>coalesce((SELECT max(asked_at) FROM questions WHERE org_id=$1 AND document=f.document),'-infinity')) ORDER BY document`,
    [orgId, run, MOST_DAYS],
  );
export const timersOf = (actor: Actor, run: string) => forActor(actor, (q) => countingIn(q, actor.orgId, run));

/** The verdict in short. The words of a model differ from run to run, and these don't. */
const inShort = (d: Exclude<DocumentResult, { decision: "match" }>) => `${d.decision}:${d.code}:${d.billed}`;

/**
 * At the end of a run, in the same transaction: closes the questions that nobody needs to answer any more, and asks the new ones.
 * The same question is not asked twice. Answers with the documents that the run asks about, and with its timers.
 */
export async function settleQuestions(q: Query, orgId: string, run: Ended, lines: readonly Line[]): Promise<{ asked: string[]; timers: Timer[] }> {
  const held = lines.flatMap(({ document, result }) => (result && result.decision !== "match" ? [{ document, asks: "question" in result ? result.question : result.message, verdict: inShort(result) }] : []));
  // A document that is on no list of the run is not open any more. A run about one document knows this only of that one.
  await q(
    `UPDATE questions SET closed_at=now() WHERE org_id=$1 AND answer IS NULL AND closed_at IS NULL AND ($2::text IS NULL OR document=$2) AND document<>ALL($3)
      AND NOT EXISTS(SELECT FROM jsonb_to_recordset($4::jsonb) AS h(document text,verdict text) WHERE h.document=questions.document AND h.verdict=questions.verdict)`,
    [orgId, run.about, [...run.elsewhere, ...lines.filter((l) => l.result === null).map((l) => l.document)], JSON.stringify(held)],
  );
  const timers = run.agent_run ? (await countingIn(q, orgId, run.agent_run)).filter((t) => held.some((h) => h.document === t.document)) : [];
  const wanted = held.filter((h) => !timers.some((t) => t.document === h.document)).map((h) => ({ id: crypto.randomUUID(), ...h }));
  const asked = await q<{ document: string }>(
    `INSERT INTO questions(id,document,run,asks,verdict) SELECT id,document,$2,asks,verdict FROM jsonb_to_recordset($3::jsonb) AS n(id uuid,document text,asks text,verdict text)
      WHERE NOT EXISTS(SELECT FROM questions o WHERE o.org_id=$1 AND o.document=n.document AND o.verdict=n.verdict AND o.closed_at IS NULL AND (o.answered_at IS NULL OR o.answered_at>now()-make_interval(days=>$4)))
     ON CONFLICT DO NOTHING RETURNING document`,
    [orgId, run.id, JSON.stringify(wanted), ANSWER_DAYS],
  );
  return { asked: asked.map((a) => a.document).sort(), timers };
}
export const openQuestions = async (q: Query, orgId: string): Promise<number> => (await q<{ n: number }>("SELECT count(*)::int AS n FROM questions WHERE org_id=$1 AND answer IS NULL AND closed_at IS NULL", [orgId]))[0]!.n;

export interface Question extends Record<string, unknown> {
  id: string;
  document: string;
  asks: string;
  asked_at: Date;
  answer: string | null;
  answered_by: string | null;
  answered_at: Date | null;
}
/** The open questions of the person's company, and the newest answers. */
export const listQuestions = (who: Who): Promise<{ open: Question[]; answered: Question[] }> =>
  forActor(who, async (q) => {
    const some = (rest: string) => q<Question>(`SELECT id,document,asks,asked_at,answer,answered_by,answered_at FROM questions WHERE org_id=$1 AND ${rest}`, [who.orgId]);
    return { open: await some("answer IS NULL AND closed_at IS NULL ORDER BY asked_at,document LIMIT 200"), answered: await some("answer IS NOT NULL ORDER BY answered_at DESC LIMIT 20") };
  });

export const isAnswer = (key: string) => key.startsWith(ANSWER);
const ANSWER = "answer:";
/** Keeps a signed-in person's answer, and wakes the worker about this document. False when nobody waits for this answer any more. */
export async function answerQuestion(who: Who, id: string, text: string): Promise<boolean> {
  const [open] = await forActor(who, (q) => q<{ run_as: string }>("SELECT run_as FROM questions WHERE id=$1 AND org_id=$2 AND answer IS NULL AND closed_at IS NULL", [id, who.orgId]));
  if (!open) return false;
  // The worker wakes as the one who asked. When that person has left, it wakes as itself.
  const runAs = (await mayAct(env, { orgId: who.orgId, userId: open.run_as })) ? open.run_as : SERVICE;
  const [key, requestId] = [ANSWER + id, crypto.randomUUID()];
  const kept = await forActor(who, async (q) => {
    const [row] = await q<{ document: string }>("UPDATE questions SET answer=$3,answered_by=$4,answered_at=now() WHERE id=$1 AND org_id=$2 AND answer IS NULL AND closed_at IS NULL RETURNING document", [id, who.orgId, text, who.userId]);
    // Both or neither: an answer that wakes nobody would lie there until the next morning.
    if (row) await rememberIn(q, runAs, { key, trigger: "an answer to the worker's question", requestId, invoice: row.document });
    return row !== undefined;
  });
  // The clock queues what does not get there now.
  if (kept) await queueEvent({ orgId: who.orgId, userId: runAs }, key, requestId).catch((error: unknown) => console.error(JSON.stringify({ answer: id, not_queued: error instanceof Error ? error.name : "unknown" })));
  return kept;
}

/** The answer behind an event, for the case record: who said what. Undefined when the event is no answer. */
export async function answerBehind(actor: Actor, eventKey: string, run: string): Promise<{ by: Actor; event: NewEvent } | undefined> {
  if (!isAnswer(eventKey)) return undefined;
  const [row] = await forActor(actor, (q) => q<{ document: string; answer: string; answered_by: string }>("SELECT document,answer,answered_by FROM questions WHERE org_id=$1 AND 'answer:'||id=$2 AND answer IS NOT NULL", [actor.orgId, eventKey]));
  return row && { by: { orgId: actor.orgId, userId: row.answered_by }, event: { document: row.document, step: "answered", run, detail: { said: row.answer }, key: eventKey } };
}

export interface StaffAnswer {
  document: string;
  asked: string;
  said: string;
  on: string;
}
/** What the company's people answered about these documents, for a session. The word of somebody who has left does not count any more. */
export async function staffAnswers(actor: Actor, documents: readonly string[]): Promise<StaffAnswer[]> {
  const rows = await forActor(actor, (q) =>
    q<StaffAnswer & { answered_by: string } & Record<string, unknown>>(
      `SELECT document,asks AS asked,answer AS said,answered_by,to_char(answered_at,'YYYY-MM-DD') AS "on" FROM (SELECT *,row_number() OVER(PARTITION BY document ORDER BY answered_at DESC) AS n
        FROM questions WHERE org_id=$1 AND document=ANY($2) AND answered_at>now()-make_interval(days=>$3)) newest WHERE n<=$4 ORDER BY document,answered_at`,
      [actor.orgId, documents, ANSWER_DAYS, ANSWERS_A_DOCUMENT],
    ),
  );
  if (rows.length === 0) return [];
  const people = await namesOf(env, actor.orgId);
  return rows.filter((r) => people.has(r.answered_by)).map(({ document, asked, said, on }) => ({ document, asked, said, on }));
}

/** For the service levels: each answer of a clerk, by the event that it became. */
export const answersIn = (q: Query, orgId: string, since: Date) =>
  q<{ id: string; document: string; from: Date }>(`SELECT '${ANSWER}'||id AS id,document,answered_at AS from FROM questions WHERE org_id=$1 AND answered_at>=$2`, [orgId, since]);
