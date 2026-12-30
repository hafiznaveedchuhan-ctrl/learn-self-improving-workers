import { WAITS_FOR_WORDS } from "../../shared/src/follow-ups.ts";
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import type { Status } from "./actions.ts";
import type { Who } from "./auth.ts";
import { forActor, type Query } from "./db.ts";
import type { Timer } from "./questions.ts";

// The word at the end of every run: one message, nothing, or a question. Code writes it from the run's own rows, in the
// transaction that ends the run, so no run ends without one and none has two. No sentence of a model or a supplier is in it.
// It is a page of the portal. Nothing is sent to anybody.

type Kind = "message" | "nothing" | "question";
export interface Dispatch extends Record<string, unknown> {
  run: string;
  kind: Kind;
  subject: string;
  words: string;
  /** False for a session of the agent alone. Its page belongs to the person who started it. */
  payment: boolean;
  at: Date;
}
export interface EndedPayment {
  id: string;
  eventKey: string | null;
  about: string | null;
  why: string;
  finished: boolean;
  /** The events that this run has answered too, because they waited for the end of a pause. */
  absorbed: readonly string[];
  lines: readonly { document: string; result: DocumentResult | null; asked: Status | null }[];
  elsewhere: readonly string[];
  /** Documents whose payment stands differently than at the end of the last run that asked. */
  moved: readonly string[];
  asked: readonly string[];
  timers: readonly Timer[];
  openQuestions: number;
}

const MOST_NAMED = 10;
const named = (documents: readonly string[]) => documents.slice(0, MOST_NAMED).join(", ") + (documents.length > MOST_NAMED ? ` and ${documents.length - MOST_NAMED} more` : "");
const MORNING = "morning:";

function wordsOf(run: EndedPayment): string {
  const { lines, elsewhere, asked, timers, about } = run;
  const paid = (...states: Status[]) => lines.filter((l) => l.asked && states.includes(l.asked)).map((l) => l.document);
  const held = lines.flatMap(({ document, result }) => (result && result.decision !== "match" ? [`${document} (${result.code.replaceAll("_", " ")})`] : []));
  const part = (documents: readonly string[], says: string) => (documents.length > 0 ? [`${says}: ${named(documents)}.`] : []);
  return [
    ...(run.why ? [run.why] : []),
    ...(about === null ? [`Open documents: ${lines.length}.`] : lines.length + elsewhere.length === 0 && run.finished ? [`${about} is not open any more.`] : []),
    ...part(paid("done", "confirmed"), "Ready to pay"),
    ...part(paid("waiting"), "Wait for a manager's yes"),
    ...part(paid("refused", "rejected"), "Full matches that may not be paid"),
    ...part(held, "Held for a person"),
    ...part(lines.filter((l) => !l.result).map((l) => l.document), "Without a verdict"),
    ...part(elsewhere, "Left to another run"),
    ...part(asked, "The worker asks you about"),
    ...timers.map((t) => `It looks at ${t.document} again on ${t.due_at.toISOString().slice(0, 10)}, for ${WAITS_FOR_WORDS[t.waits_for]}.`),
    ...(run.openQuestions > 0 ? [`Questions that wait for an answer: ${run.openQuestions}.`] : []),
  ].join(" ");
}

async function write(q: Query, orgId: string, { run, kind, subject, words, payment, morning = null }: Omit<Dispatch, "at"> & { morning?: string | null }): Promise<void> {
  // The same bad news once a day is enough. A budget that is reached would otherwise say so for every new invoice.
  const told = kind === "message" && !morning && (await q("SELECT 1 FROM dispatches WHERE org_id=$1 AND kind='message' AND subject=$2 AND words=$3 AND at>now()-interval '1 day'", [orgId, subject, words])).length > 0;
  await q("INSERT INTO dispatches(run,kind,subject,words,payment,morning) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING", [run, told ? "nothing" : kind, subject, words, payment, morning]);
}

export async function dispatchPayment(q: Query, orgId: string, run: EndedPayment): Promise<void> {
  const morning = [run.eventKey ?? "", ...run.absorbed].filter((key) => key.startsWith(MORNING)).sort().at(-1)?.slice(MORNING.length) ?? null;
  const answered = run.eventKey?.startsWith("answer:") ?? false;
  const kind: Kind = morning ? "message" : run.asked.length > 0 ? "question" : answered || !run.finished || run.moved.length > 0 ? "message" : "nothing";
  await write(q, orgId, { run: run.id, kind, subject: morning ? `Morning report, ${morning}` : answered ? `Your answer about ${run.about ?? ""}` : run.about ? `About ${run.about}` : "Payment run", words: wordsOf(run), payment: true, morning });
}

/** A session of the agent alone. Who started it reads it on its own page, so only a failure is worth a message. */
export const dispatchSession = (q: Query, orgId: string, { id, job, accepted, reason }: { id: string; job: string | null; accepted: boolean; reason: string }): Promise<void> =>
  write(q, orgId, { run: id, kind: accepted ? "nothing" : "message", subject: job ?? "Triage by the agent alone", words: accepted ? "Finished." : `It stopped: ${reason.replaceAll("_", " ")}.`, payment: false });

/** What the runs of the person's company had to say. Those that had nothing to say are counted, not listed. */
export const listDispatches = (who: Who): Promise<{ said: Dispatch[]; silent: number }> =>
  forActor(who, async (q) => ({
    said: await q<Dispatch>("SELECT run,kind,subject,words,payment,at FROM dispatches WHERE org_id=$1 AND kind<>'nothing' ORDER BY at DESC LIMIT 50", [who.orgId]),
    silent: (await q<{ n: number }>("SELECT count(*)::int AS n FROM dispatches WHERE org_id=$1 AND kind='nothing' AND at>now()-interval '7 days'", [who.orgId]))[0]!.n,
  }));

/** For the service levels: when each morning's report was there, and the first morning of all that is known here. */
export async function morningsIn(q: Query, orgId: string, since: Date): Promise<{ reports: Map<string, Date>; first: string | null }> {
  const reports = await q<{ day: string; at: Date }>("SELECT morning::text AS day,at FROM dispatches WHERE org_id=$1 AND morning IS NOT NULL AND at>=$2", [orgId, since]);
  const [row] = await q<{ first: string | null }>("SELECT least((SELECT min(morning)::text FROM dispatches WHERE org_id=$1),(SELECT min(substr(event_key,9)) FROM inbox_events WHERE org_id=$1 AND event_key ~ '^morning:\\d{4}-\\d\\d-\\d\\d$')) AS first", [orgId]);
  return { reports: new Map(reports.map((r) => [r.day, r.at])), first: row?.first ?? null };
}
