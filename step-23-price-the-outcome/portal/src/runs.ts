import type { MemoryVersion } from "../../shared/src/memory.ts";
import type { TriageResult } from "../../shared/src/triage-result.ts";
import { decided, reportEvents } from "./actions.ts";
import type { Who } from "./auth.ts";
import { withBudget } from "./budget.ts";
import { FEEDBACK_ROUNDS, MONTH_END_DOLLARS, SESSION_DOLLARS } from "./config.ts";
import { forActor, forManager, SERVICE, type Actor, type Query } from "./db.ts";
import { dispatchSession } from "./dispatches.ts";
import { answerSession, HostError, readSession, sendBack, startSession, vaultWorks, type HostEvent, type HostSession, type Pending } from "./host.ts";
import { keepFlags, keepNotes, memoryFor, memoryRead } from "./memory.ts";
import { keepFollowUps, type StaffAnswer } from "./questions.ts";
import { queueCheck } from "./queue.ts";

/** One triage that the check by code has judged. */
export interface Attempt {
  seq: number;
  time: string;
  passed: boolean;
  problems: string[];
}
export interface Run extends Record<string, unknown> {
  id: string;
  user_id: string;
  session_id: string | null;
  trigger: string;
  event_key: string | null;
  /** The long job that this run is one session of. Null for a normal triage. */
  job: string | null;
  request_id: string | null;
  status: "starting" | "running" | "waiting" | "ended" | "interrupted";
  stop_reason: string | null;
  accepted: boolean | null;
  sign_in_again: boolean;
  dollars: number;
  turns: number;
  pending: Pending;
  attempts: Attempt[];
  /** The accepted triage. Null while there is none. */
  result: TriageResult | null;
  /** Why nothing was handed over. */
  answer: string;
  started_at: Date;
  /** The versions that its session read. Empty when it worked without memory, or has not started. */
  memory: MemoryVersion[];
}
const COLUMNS = "id,user_id,session_id,trigger,event_key,job,request_id,status,stop_reason,accepted,sign_in_again,dollars::float8 AS dollars,turns,pending,attempts,result,answer,started_at,memory";
const RUN_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ownerOf = (orgId: string, run: Run): Actor => ({ orgId, userId: run.user_id });
export const isOpen = (run: Run) => run.status === "starting" || run.status === "running" || run.status === "waiting";

export const vaultOf = async (actor: Actor) =>
  (await forActor(actor, (q) => q<{ vault_id: string; ends_at: Date }>("SELECT vault_id,ends_at FROM vaults WHERE org_id=$1 AND user_id=$2", [actor.orgId, actor.userId])))[0];

export async function rememberVault(who: Who, vaultId: string, endsAt: Date): Promise<void> {
  await forActor(who, (q) => q("INSERT INTO vaults(vault_id,ends_at) VALUES($1,$2) ON CONFLICT(org_id,user_id) DO UPDATE SET vault_id=excluded.vault_id,ends_at=excluded.ends_at", [vaultId, endsAt]));
}

export interface NewRun {
  company: string;
  vaultId: string;
  trigger: string;
  requestId: string;
  /** The event that woke the worker. Not there when a person clicked. */
  eventKey?: string;
  /** A long job. A new run with the same job goes on where the last one stopped. */
  job?: string;
  /** The exceptions of a payment run. The session decides these and no others. */
  documents?: string[];
  /** What the company's people answered about them. */
  answers?: StaffAnswer[];
  /** The payment run that this session belongs to. The session gets its id, so both are one worker for the action layer. */
  id?: string;
}
/**
 * Starts one session for one actor, and hands it to the outer loop. The same event never starts a second one.
 * When the company's month has no room for it, the run's row says so, and no session starts.
 */
export async function beginRun(actor: Actor, wanted: NewRun): Promise<string | undefined> {
  const fresh = wanted.id ?? crypto.randomUUID();
  const { eventKey = null, requestId, trigger, job, documents, answers } = wanted;
  const dollars = job ? MONTH_END_DOLLARS : SESSION_DOLLARS;
  const { added, refused } = await withBudget(actor, dollars, async (q, refused) => {
    // A person whose own run is open gets that one, and no note about the budget.
    if (refused && !eventKey && (await q("SELECT id FROM runs WHERE org_id=$1 AND user_id=$2 AND event_key IS NULL AND status IN ('starting','running','waiting')", [actor.orgId, actor.userId])).length > 0) return { added: undefined, refused };
    const [row] = await q<{ id: string }>(
      `INSERT INTO runs(id,session_id,trigger,event_key,request_id,job,reserved,status,stop_reason,accepted,answer) VALUES($1,$2,$3,$4,$5,$6,$7,${refused ? "'ended','budget_reached',false,$8" : "'starting',NULL,NULL,$8"}) ON CONFLICT DO NOTHING RETURNING id`,
      [fresh, refused ? null : `sess_${fresh}`, trigger, eventKey, requestId, job ?? null, refused ? 0 : dollars, refused ?? ""],
    );
    if (row && refused) await sayEnd(q, actor.orgId, { id: row.id, job: job ?? null, event_key: eventKey }, false, "budget_reached");
    return { added: row?.id, refused };
    // The agent's part of a payment run that has begun. Everything else is a new run.
  }, { begun: eventKey?.startsWith("payment:") ?? false });
  if (added && refused) return added;
  let id = added;
  if (!id) {
    // A person's click while their run is open, or an event that was delivered twice.
    if (!eventKey) return undefined;
    const [old] = await forActor(actor, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE org_id=$1 AND event_key=$2`, [actor.orgId, eventKey]));
    if (!old || old.status !== "starting") return old?.id;
    id = old.id; // The first delivery stopped halfway. The session's id is the same, so it starts once.
  }
  // The newest version now, for the whole run. The company is the one that the server found out.
  const memory = await memoryFor(actor);
  try {
    await startSession(`sess_${id}`, actor.orgId, wanted.company, wanted.vaultId, trigger, dollars, memory, { ...(job && { job }), ...(documents && { documents }), ...(answers && { answers }) });
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    // The queue tries again later. A person sees at once that it did not work.
    if (eventKey && (error.status >= 500 || error.status === 429)) throw error;
    await endUnstarted(actor, id, error.message);
    return id;
  }
  await forActor(actor, (q) => q("UPDATE runs SET status='running' WHERE id=$1 AND status='starting'", [id]));
  await queueCheck(actor, { id, requestId, caseId: eventKey ?? id });
  return id;
}

const endUnstarted = (actor: Actor, id: string, why: string) =>
  forActor(actor, async (q) => {
    const [run] = await q<Pick<Run, "id" | "job" | "event_key">>("UPDATE runs SET status='ended',stop_reason='not_started',accepted=false,answer=$2 WHERE id=$1 AND status='starting' RETURNING id,job,event_key", [id, why]);
    if (run) await sayEnd(q, actor.orgId, run, false, "not_started");
  });
/** The word at the end of a run. The agent's part of a payment run has none of its own: the payment run speaks for both. */
const sayEnd = async (q: Query, orgId: string, { id, job, event_key }: Pick<Run, "id" | "job" | "event_key">, accepted: boolean, reason: string): Promise<void> =>
  event_key?.startsWith("payment:") ? undefined : dispatchSession(q, orgId, { id, job, accepted, reason });

export type Started = { run: string } | { signInFirst: true } | { busy: true };
/**
 * Starts a triage for the signed-in person at their own company, with their own vault. The caller gives nothing else.
 * `job` comes from our own clock, never from the browser. "busy" means that their open run does other work.
 */
export async function startRun(who: Who, job?: string): Promise<Started> {
  if (job && who.role !== "manager") throw new Error("Only a manager starts a month-end job.");
  // A run that has ended since anybody last looked must not block a new one.
  for (const run of await listRuns(who)) if (isOpen(run)) await advance(who, run);
  const vault = await vaultOf(who);
  if (!vault || !(await vaultWorks(who, vault.vault_id))) return { signInFirst: true };
  const started = await beginRun(who, { company: who.company, vaultId: vault.vault_id, trigger: job ? `${job}, by hand` : "portal, by hand", requestId: crypto.randomUUID(), ...(job && { job }) });
  if (started) return { run: started };
  const open = (await listRuns(who)).find((run) => isOpen(run) && !run.event_key);
  if (!open) throw new Error("The open run has just ended. Start again.");
  return open.job === (job ?? null) ? { run: open.id } : { busy: true };
}

const list = (who: Who, userId: string) => forActor(who, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE org_id=$1 AND user_id=$2 ORDER BY started_at DESC LIMIT 50`, [who.orgId, userId]));
export const listRuns = (who: Who) => list(who, who.userId);
/** The worker's own runs, which belong to the whole company. */
export const listCompanyRuns = (who: Who) => list(who, SERVICE);

export interface OpenedRun {
  run: Run;
  events: HostEvent[];
  /** The host did not answer, so this is the last known state. */
  stale: boolean;
}
/** A person's own run, or one of the worker's own at their company. */
export async function openRun(who: Who, id: string): Promise<OpenedRun | undefined> {
  if (!RUN_ID.test(id)) return undefined;
  const [run] = await forActor(who, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE id=$1 AND org_id=$2 AND user_id IN ($3,'service')`, [id, who.orgId, who.userId]));
  return run && advance(ownerOf(who.orgId, run), run);
}
export const readRun = async (actor: Actor, id: string) => (await forActor(actor, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE id=$1 AND org_id=$2 AND user_id=$3`, [id, actor.orgId, actor.userId])))[0];

const attemptsIn = (events: HostEvent[]): Attempt[] =>
  events.flatMap((e) => (e.type === "session.ended" ? [{ seq: e.seq, time: e.time, passed: e.accepted, problems: e.problems }] : []));

/**
 * The outer loop, one step at a time. It copies the session's state into the run's row, and when the check
 * by code has refused the triage, it sends that back to the same session, at most FEEDBACK_ROUNDS times.
 * The queue calls it while a run is open. Calling it more often, or twice at once, changes nothing.
 */
export async function advance(owner: Actor, run: Run, { rounds = FEEDBACK_ROUNDS } = {}): Promise<OpenedRun> {
  if (!run.session_id) return { run, events: [], stale: false };
  let session: HostSession;
  try {
    session = await readSession(run.session_id);
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    if (error.status === 404 && run.status === "starting" && Date.now() - run.started_at.getTime() > 3_600_000) {
      await endUnstarted(owner, run.id, "The session was never started.");
      return { run: { ...run, status: "ended", stop_reason: "not_started", accepted: false }, events: [], stale: false };
    }
    return { run, events: [], stale: isOpen(run) && run.status !== "starting" };
  }
  const { events } = session;
  if (!isOpen(run)) return { run, events, stale: false };
  const last = events.at(-1);
  const now: Run = { ...run, status: session.status, pending: [], attempts: attemptsIn(events), memory: memoryRead(events) ?? run.memory };
  if (session.status === "waiting" && last?.type === "session.waiting") Object.assign(now, { pending: last.pending, dollars: last.dollars, turns: last.turns });
  if (last?.type === "session.ended") {
    Object.assign(now, { dollars: last.dollars, turns: last.turns });
    // Only a finished triage can be corrected. A session that a limit or a failure stopped has failed.
    // A job checks each part itself, and a person starts it again, so it never gets a round of feedback.
    const correctable = run.job === null && !last.accepted && last.stop.reason === "finished" && now.attempts.length <= rounds;
    if (correctable) {
      try {
        await sendBack(run.session_id, last.seq);
      } catch (error) {
        if (!(error instanceof HostError)) throw error;
        return { run, events, stale: true }; // The next look tries again.
      }
      now.status = "running";
    } else Object.assign(now, { stop_reason: last.accepted || last.stop.reason !== "finished" ? last.stop.reason : "check_failed", accepted: last.accepted, sign_in_again: last.sign_in_again, result: last.accepted ? last.result : null, answer: last.accepted ? "" : last.problems.join("\n") });
  }
  // The case record comes first. When it can't be written, this row stays open, and the next look writes both.
  // A payment run reports its agent's verdicts itself, after code has confirmed the matches.
  if (now.result && !run.event_key?.startsWith("payment:")) {
    try {
      await reportEvents(owner, now.result.documents.map((d) => decided(run.id, d, "agent")));
    } catch (error) {
      if (!(error instanceof HostError)) throw error;
      return { run, events, stale: true };
    }
  }
  if (session.status === "interrupted") Object.assign(now, { stop_reason: "interrupted", accepted: false });
  if (!isOpen(now)) await keepNotes(owner, run.id, session.scratch);
  await forActor(owner, async (q) => {
    await keepFlags(q, run.id, run.session_id!, events);
    await keepFollowUps(q, run.id, events);
    await q("UPDATE runs SET status=$2,seen=$3,stop_reason=$4,accepted=$5,sign_in_again=$6,dollars=$7,turns=$8,pending=$9,answer=$10,attempts=$11,result=$12,memory=$13 WHERE id=$1 AND seen<=$3", [
      now.id, now.status, last?.seq ?? 0, now.stop_reason, now.accepted, now.sign_in_again, now.dollars, now.turns, JSON.stringify(now.pending), now.answer, JSON.stringify(now.attempts), now.result && JSON.stringify(now.result), JSON.stringify(now.memory),
    ]);
    if (!isOpen(now)) await sayEnd(q, owner.orgId, now, now.accepted === true, now.stop_reason ?? "unknown");
  });
  return { run: now, events, stale: false };
}

export interface Proposal {
  run: string;
  startedBy: string;
  pending: Pending;
}
/** For managers: sessions that a tool has paused with a question. No action waits like this: those are in the action layer. */
export async function listProposals(who: Who): Promise<Proposal[]> {
  const open = await forManager(who, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE org_id=$1 AND status IN ('running','waiting') ORDER BY started_at`, [who.orgId]));
  const now = await Promise.all(open.map((run) => advance(ownerOf(who.orgId, run), run)));
  return now.filter(({ run }) => run.status === "waiting").map(({ run }) => ({ run: run.id, startedBy: run.user_id === SERVICE ? "the worker" : run.user_id, pending: run.pending }));
}

export type Decisions = Map<string, "approve" | "reject">;
/** "gone" also means another company's run: a manager can't tell the two apart. */
export async function answerProposals(who: Who, id: string, decisions: Decisions, because: string): Promise<"answered" | "gone" | "changed"> {
  if (!RUN_ID.test(id)) return "gone";
  const [run] = await forManager(who, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE id=$1 AND org_id=$2 AND status='waiting'`, [id, who.orgId]));
  if (!run?.session_id) return "gone";
  // Every proposal needs an answer, and only what was shown can be answered.
  if (run.pending.length !== decisions.size || !run.pending.every((p) => decisions.has(p.subject))) return "changed";
  const those = (wanted: string) => [...decisions].filter(([, said]) => said === wanted).map(([subject]) => subject);
  try {
    await answerSession(run.session_id, { approve: those("approve"), reject: those("reject"), because });
  } catch (error) {
    // Another manager was first, or the session has moved on.
    if (error instanceof HostError && (error.status === 409 || error.status === 400)) return "changed";
    throw error;
  }
  await forManager(who, (q) => q("UPDATE runs SET status='running',pending='[]',answered_by=$2 WHERE id=$1 AND status='waiting'", [id, who.userId]));
  await queueCheck(ownerOf(who.orgId, run), { id, requestId: run.request_id ?? crypto.randomUUID(), caseId: run.event_key ?? id });
  return "answered";
}
