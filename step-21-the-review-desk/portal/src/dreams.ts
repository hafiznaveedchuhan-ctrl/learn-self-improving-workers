import { Candidate } from "../../shared/src/candidate.ts";
import { sha256, type MemoryVersion } from "../../shared/src/memory.ts";
import { decisionsOf } from "./actions.ts";
import type { Who } from "./auth.ts";
import { withBudget } from "./budget.ts";
import { DREAM_DEAD_MINUTES, DREAM_DOLLARS, DREAM_LOOK_BACK_DAYS, MOST_DREAM_SESSIONS } from "./config.ts";
import { forClock, forDreamer, forManager, SERVICE, type Query } from "./db.ts";
import { dreamAt, HostError, type Dreamt, type NewDream } from "./host.ts";
import { flagsOf, memoryFor } from "./memory.ts";
import { worksIn } from "./payments.ts";
import { candidateOf, keepCandidate } from "./storage.ts";

// The second loop. One dream reads what one company's finished sessions did in two weeks, and its proposals are stored
// beside the published memory. Nothing in this file publishes one, and no run ever reads them: step 19's protocol decides.

export type DreamReason = "finished" | "nothing_to_read" | "budget_reached" | "failed" | "lost" | (string & {});
export interface DreamRow extends Record<string, unknown> {
  id: string;
  event_key: string;
  trigger: string;
  since: Date;
  until: Date;
  status: "working" | "ended";
  stop_reason: DreamReason | null;
  why: string;
  sessions: string[];
  memory: MemoryVersion[];
  /** The files that this dream wrote, and what each must hash to. */
  candidates: { id: string; sha256: string }[];
  refused: number;
  dollars: number;
  turns: number;
  dreamt_by: string;
  started_at: Date;
}
const COLUMNS = "id,event_key,trigger,since,until,status,stop_reason,why,sessions,memory,candidates,refused,dollars::float8 AS dollars,turns,dreamt_by,started_at";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const isDream = (eventKey: string) => eventKey.startsWith("dream:");

/** The sessions of one company that a dream may read, the newest first when there are too many. Postgres shows it finished work only. */
async function select(q: Query, orgId: string, { since, until }: Pick<DreamRow, "since" | "until">) {
  const runs = await q<{ id: string; session_id: string; event_key: string | null; job: string | null; day: string }>(
    `SELECT r.id,r.session_id,r.event_key,r.job,to_char(r.started_at AT TIME ZONE coalesce((SELECT time_zone FROM companies WHERE org_id=$1),'UTC'),'YYYY-MM-DD') AS day
     FROM runs r WHERE r.org_id=$1 AND r.status='ended' AND r.purpose='work' AND r.session_id IS NOT NULL AND r.started_at>=$2 AND r.started_at<$3 ORDER BY r.started_at DESC LIMIT $4`,
    [orgId, since, until, MOST_DREAM_SESSIONS],
  );
  const payments = runs.flatMap((r) => (r.event_key?.startsWith("payment:") ? [r.event_key.slice("payment:".length)] : []));
  const works = await worksIn(q, orgId, payments);
  const flags = await flagsOf(q, orgId, runs.map((r) => r.id));
  const workOf = ({ id, event_key, job }: (typeof runs)[number]) => job ?? (event_key?.startsWith("payment:") ? works.get(event_key.slice("payment:".length)) : event_key) ?? `run ${id}`;
  return { sessions: runs.reverse().map((r) => ({ id: r.session_id, work: workOf(r), day: r.day })), flags };
}

interface Ending extends Partial<Pick<DreamRow, "why" | "sessions" | "memory" | "candidates">> {
  reason: DreamReason;
  dollars: number;
  done?: Dreamt;
}
/** Ends a dream that is still at work. What it cost takes the place of what was set aside. */
const end = (orgId: string, id: string, { reason, dollars, why = "", sessions = [], memory = [], candidates = [], done }: Ending) =>
  forDreamer(orgId, (q) =>
    q(
      `UPDATE dreams SET status='ended',ended_at=now(),stop_reason=$2,why=$3,dollars=$4,reserved=0,sessions=$5,memory=$6,candidates=$7,refused=$8,turns=$9,input_tokens=$10,output_tokens=$11,dreamt_by=$12,trace=$13
       WHERE id=$1 AND status='working' RETURNING id`,
      [
        id, reason, why, dollars, JSON.stringify(sessions), JSON.stringify(memory), JSON.stringify(candidates), done?.refused ?? 0, done?.turns ?? 0, done?.input_tokens ?? 0, done?.output_tokens ?? 0,
        done ? `${done.model}; agent ${done.versions.agent}, policies ${done.versions.policies}` : "", JSON.stringify(done?.events ?? []),
      ],
    ),
  );

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "candidate";
/** Writes each proposal to the dream's own place. A second writing of the same dream gives the same files. */
async function store(orgId: string, dream: string, memory: MemoryVersion[], sent: ReadonlySet<string>, done: Dreamt): Promise<DreamRow["candidates"]> {
  const files = await Promise.all(
    done.candidates.map(async (checked, i) => {
      // The host has checked each quote. This part checks what it knows itself: which sessions it has handed over.
      if (checked.evidence.some((e) => !sent.has(e.session))) throw new Error("A candidate cites a session that this dream did not get.");
      const id = `${i + 1}-${slug(checked.title)}`;
      const text = JSON.stringify(Candidate.parse({ id, org_id: orgId, dream, memory: memory.map(({ owner, version }) => ({ owner, version })), ...checked }), null, 2);
      return { id, text, sha256: await sha256(text) };
    }),
  );
  await Promise.all(files.map((f) => keepCandidate(orgId, dream, f.id, f.text, f.sha256)));
  return files.map(({ id, sha256 }) => ({ id, sha256 }));
}

/**
 * One dream, from the event that asks for it to its stored candidates. The same event never starts two. A dream that fails
 * is not tried again: the next one reads the same two weeks. Answers with how it ended, or undefined when it had begun already.
 */
export async function runDream(orgId: string, company: string, { eventKey, trigger }: { eventKey: string; trigger: string }): Promise<DreamReason | undefined> {
  const actor = { orgId, userId: SERVICE };
  const [row] = await withBudget(actor, DREAM_DOLLARS, (q, refused) =>
    q<DreamRow>(
      `INSERT INTO dreams(id,event_key,trigger,since,reserved,status,stop_reason,why,ended_at) VALUES($1,$2,$3,now()-make_interval(days=>$4),${refused ? "0,'ended','budget_reached',$5,now()" : "$5::numeric,'working',NULL,'',NULL"}) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
      [crypto.randomUUID(), eventKey, trigger, DREAM_LOOK_BACK_DAYS, refused ?? DREAM_DOLLARS],
    ),
  );
  if (!row) return undefined;
  if (row.status === "ended") return row.stop_reason!;
  // Before the host has the request nothing is spent. After it, only its answer says how much.
  let dollars = 0;
  let known: Pick<Ending, "memory" | "sessions" | "done"> = {};
  const over = async (ending: Omit<Ending, "dollars">) => {
    await end(orgId, row.id, { dollars, ...known, ...ending });
    return ending.reason;
  };
  try {
    const { sessions, flags } = await forDreamer(orgId, (q) => select(q, orgId, row));
    if (sessions.length === 0) return await over({ reason: "nothing_to_read", why: "The worker finished no session in these days." });
    const snapshots = await memoryFor(actor);
    // A run may work without a layer. A dream may not: it would propose again what stands in the part that it can't see.
    if (snapshots.length < 2) return await over({ reason: "failed", why: "A layer of the published memory could not be read." });
    const memory = snapshots.map(({ files: _, ...version }) => version);
    const people = await decisionsOf(orgId, row.since, row.until);
    known = { memory };
    dollars = DREAM_DOLLARS;
    let done: Dreamt;
    try {
      done = await dreamAt(orgId, company, { sessions, flags, people, memory: snapshots }, DREAM_DOLLARS);
    } catch (error) {
      // The host refuses before any model has read a word.
      if (error instanceof HostError && error.status < 500) dollars = 0;
      throw error;
    }
    dollars = done.dollars;
    known = { memory, sessions: done.read, done };
    const candidates = await store(orgId, row.id, memory, new Set(sessions.map((s) => s.id)), done);
    return await over({ reason: done.stop.reason, why: done.stop.reason === "finished" ? "" : done.stop.detail, candidates });
  } catch (error) {
    console.error(JSON.stringify({ alarm: "dream_failed", tenant: orgId, dream: row.id, error: error instanceof Error ? error.name : "unknown", ...(error instanceof HostError && { status: error.status }) }));
    return over({ reason: "failed", why: error instanceof HostError ? error.message : "Something went wrong on our side." });
  }
}

/** For an event whose dream never began, after the queue's last try. */
export async function dreamNotStarted(orgId: string, { eventKey, trigger }: { eventKey: string; trigger: string }): Promise<void> {
  const [row] = await withBudget({ orgId, userId: SERVICE }, 0, (q) =>
    q<{ id: string }>("INSERT INTO dreams(id,event_key,trigger,since) VALUES($1,$2,$3,now()) ON CONFLICT DO NOTHING RETURNING id", [crypto.randomUUID(), eventKey, trigger]));
  if (row) await end(orgId, row.id, { reason: "failed", dollars: 0, why: "The dream could not be started after several tries." });
}

/** The clock ends what died at work. Nobody knows what it cost, so all that was set aside counts. */
export async function endLostDreams(problem: (orgId: string, error: unknown) => void): Promise<void> {
  const lost = await forClock((q) => q<{ org_id: string; id: string; reserved: number }>("SELECT org_id,id,reserved::float8 AS reserved FROM dreams WHERE status='working' AND started_at<now()-make_interval(mins=>$1)", [DREAM_DEAD_MINUTES]));
  for (const { org_id, id, reserved } of lost) await end(org_id, id, { reason: "lost", dollars: reserved, why: "The dream broke off. The next one reads the same days." }).catch((error: unknown) => problem(org_id, error));
}

/** For managers: the dreams of their own company, the newest first. */
export const listDreams = (who: Who) => forManager(who, (q) => q<DreamRow>(`SELECT ${COLUMNS} FROM dreams WHERE org_id=$1 ORDER BY started_at DESC LIMIT 30`, [who.orgId]));
/** One dream with its candidates. A file that is gone or is not what the dream wrote is named in `spoiled`, and not shown. */
export async function openDream(who: Who, id: string): Promise<{ dream: DreamRow; candidates: Candidate[]; spoiled: string[] } | undefined> {
  if (!UUID.test(id)) return undefined;
  const [dream] = await forManager(who, (q) => q<DreamRow>(`SELECT ${COLUMNS} FROM dreams WHERE id=$1 AND org_id=$2`, [id, who.orgId]));
  if (!dream) return undefined;
  return { dream, ...(await candidatesIn(who.orgId, dream)) };
}
async function candidatesIn(orgId: string, dream: DreamRow): Promise<{ candidates: Candidate[]; spoiled: string[] }> {
  const read = await Promise.all(dream.candidates.map(async (c) => ({ ...c, text: await candidateOf(orgId, dream.id, c.id) })));
  const good = await Promise.all(read.map(async (c) => c.text !== undefined && (await sha256(c.text)) === c.sha256));
  return { candidates: read.filter((_, i) => good[i]).map((c) => Candidate.parse(JSON.parse(c.text!))), spoiled: read.filter((_, i) => !good[i]).map((c) => c.id) };
}

/** For the promotion protocol: what a finished dream proposed. Empty while it is at work, and for an event that made no dream. */
export async function proposedBy(orgId: string, eventKey: string): Promise<Candidate[]> {
  const [dream] = await forDreamer(orgId, (q) => q<DreamRow>(`SELECT ${COLUMNS} FROM dreams WHERE org_id=$1 AND event_key=$2 AND status='ended'`, [orgId, eventKey]));
  return dream ? (await candidatesIn(orgId, dream)).candidates : [];
}
/**
 * For the promotion protocol: one candidate with everything that its evidence can be looked up in. The sessions' works are
 * found out again here, from the portal's own runs, and what people said is asked for the same days as the dream's.
 */
export async function behindCandidate(orgId: string, id: string, candidate: string): Promise<({ candidate: Candidate } & Pick<NewDream, "sessions" | "people">) | undefined> {
  const found = await forDreamer(orgId, async (q) => {
    const [dream] = await q<DreamRow>(`SELECT ${COLUMNS} FROM dreams WHERE id=$1 AND org_id=$2`, [id, orgId]);
    return dream && { dream, ...(await select(q, orgId, dream)) };
  });
  const proposed = found && (await candidatesIn(orgId, found.dream)).candidates.find((c) => c.id === candidate);
  if (!proposed) return undefined;
  const { dream, sessions } = found;
  return { candidate: proposed, sessions: sessions.filter((s) => dream.sessions.includes(s.id)), people: await decisionsOf(orgId, dream.since, dream.until) };
}
