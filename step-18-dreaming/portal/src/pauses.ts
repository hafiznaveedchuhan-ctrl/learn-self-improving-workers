import { env } from "cloudflare:workers";
import { inDrill } from "../../shared/src/faults.ts";
import { recoveryWaits } from "../../shared/src/on-fault.ts";
import type { Who } from "./auth.ts";
import { forActor, forClock, type Actor, type Query } from "./db.ts";

// A payment run that a fault cut short pauses its company. Events wait, and a new run starts by itself after a while.
// After the last of these runs a manager decides. Every run reads all open documents again, so nothing is lost by waiting,
// and the action layer reads its own records first, so nothing is asked for twice.

export interface Pause extends Record<string, unknown> {
  id: string;
  run_as: string;
  why: string;
  since: Date;
  tries: number;
  /** Null when a manager must decide. */
  next_at: Date | null;
}
const COLUMNS = "id,run_as,why,since,tries,next_at";
/** The event of the next run that starts by itself. The same one never starts two. */
export const recoveryKey = ({ id, tries }: Pick<Pause, "id" | "tries">) => `recovery:${id}:${tries + 1}`;
/** The same in SQL, for the row that stands there now. */
const KEY = "'recovery:'||pauses.id||':'||(pauses.tries+1)";

export const pauseOf = async (actor: Actor): Promise<Pause | undefined> => (await forActor(actor, (q) => q<Pause>(`SELECT ${COLUMNS} FROM pauses WHERE org_id=$1`, [actor.orgId])))[0];
/** For the clock: the companies whose next run is due. */
export const duePauses = () => forClock((q) => q<Pause & { org_id: string }>(`SELECT org_id,${COLUMNS} FROM pauses WHERE next_at<=now()`));

/** `fault`: something that the run needs did not work. `other`: a reason that a new run would meet again, such as a sign-in that has ended. */
export type Ending = "done" | "fault" | "other";
/** Call this in the transaction that ends the run, so that no crash can lose the one without the other. */
export async function onRunEnd(q: Query, orgId: string, run: { event_key: string | null; started_at: Date }, how: Ending, why: string): Promise<void> {
  if (how === "fault") {
    // Only the recovery's own runs count as its tries. Any other run that fails meanwhile changes nothing.
    await q(
      `INSERT INTO pauses(id,why,next_at) VALUES($1,$2,now()+make_interval(secs=>($3::float8[])[1]))
       ON CONFLICT(org_id) DO UPDATE SET tries=pauses.tries+1,why=excluded.why,next_at=now()+make_interval(secs=>($3::float8[])[pauses.tries+2]) WHERE $4=${KEY}`,
      [crypto.randomUUID(), why, recoveryWaits(inDrill(env.FAULTS)), run.event_key],
    );
  } else if (how === "done") {
    const ended = await q("DELETE FROM pauses WHERE org_id=$1 RETURNING id", [orgId]);
    // This run has read every document that was there when it began, so what waited since before needs no run of its own.
    // A dream is no such run: its event goes on by itself.
    if (ended.length > 0) await q("UPDATE inbox_events SET queued_at=now() WHERE org_id=$1 AND queued_at IS NULL AND received_at<$2 AND event_key NOT LIKE 'dream:%'", [orgId, run.started_at]);
  } else await q(`DELETE FROM pauses WHERE org_id=$1 AND $2=${KEY}`, [orgId, run.event_key]);
}

/** After the last try a manager lets the worker try again from the beginning. Undefined when no decision is open. */
export async function tryAgain(who: Who): Promise<Pause | undefined> {
  if (who.role !== "manager") throw new Error("Only a manager decides this.");
  return (await forActor(who, (q) => q<Pause>(`UPDATE pauses SET id=$2,tries=0,next_at=now() WHERE org_id=$1 AND next_at IS NULL RETURNING ${COLUMNS}`, [who.orgId, crypto.randomUUID()])))[0];
}
