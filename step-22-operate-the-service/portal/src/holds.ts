import { tellHold } from "./actions.ts";
import type { Who } from "./auth.ts";
import { forActor, forClock, forOperator, forService, type Actor, type Query } from "./db.ts";
import { queueWaiting } from "./queue.ts";

// pause_company and resume_company: an operator of Stockroom stops the worker for one company and lets it go on. While a
// company is on hold no new run of it starts. A run that has begun goes to its end, and every event stays in the inbox.
// This is not the pause after a fault (pauses.ts), which the system begins and ends by itself. Neither ends the other.

export interface Hold extends Record<string, unknown> {
  id: string;
  because: string;
  begun_by: string;
  since: Date;
}
/** Thrown by every start of a run while the company is on hold. The inbox keeps the event, and a page tells the person. */
export class OnHold extends Error {
  constructor() {
    super("Stockroom has stopped the worker for your company for now, so no new run starts. What has arrived is kept. See the page Status.");
  }
}
/** One start at a time for each company. A hold waits here too, so no run can begin in the moment after it. */
export const oneAtATime = (q: Query, orgId: string) => q("SELECT pg_advisory_xact_lock(hashtextextended('portal budget '||$1,0))", [orgId]);
export const holdIn = async (q: Query, orgId: string): Promise<Hold | undefined> => (await q<Hold>("SELECT id,because,begun_by,since FROM holds WHERE org_id=$1 AND ended_at IS NULL", [orgId]))[0];
/** For everybody at the company, and for its worker: is it stopped now? */
export const holdOf = (who: Actor) => forActor(who, (q) => holdIn(q, who.orgId));

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const quiet = (orgId: string, error: unknown) => console.error(JSON.stringify({ hold: "not told yet", tenant: orgId, error: error instanceof Error ? error.name : "unknown" }));
/** `service` is the address of the company's page for operators. False when there is no such company, or it is on hold already. */
export async function pauseCompany(who: Who, service: string, because: string): Promise<boolean> {
  if (!UUID.test(service)) return false;
  const orgId = await forOperator(who, async (q) => {
    const [company] = await q<{ org_id: string }>("SELECT org_id FROM companies WHERE service_ref=$1", [service]);
    if (!company) return undefined;
    await oneAtATime(q, company.org_id);
    const added = await q("INSERT INTO holds(id,org_id,because,begun_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id", [crypto.randomUUID(), company.org_id, because, who.userId]);
    return added.length > 0 ? company.org_id : undefined;
  });
  if (orgId) await tellHolds(quiet, orgId);
  return orgId !== undefined;
}
/** The events that waited go to the queue at once, the oldest first. The clock comes for what this leaves behind. */
export async function resumeCompany(who: Who, service: string, because: string): Promise<boolean> {
  if (!UUID.test(service)) return false;
  const [ended] = await forOperator(who, (q) => q<{ org_id: string }>("UPDATE holds SET ended_at=now(),ended_by=$2,ended_because=$3 WHERE ended_at IS NULL AND org_id=(SELECT org_id FROM companies WHERE service_ref=$1) RETURNING org_id", [service, who.userId, because]));
  if (!ended) return false;
  await tellHolds(quiet, ended.org_id);
  await queueWaiting(quiet, ended.org_id).catch((error: unknown) => quiet(ended.org_id, error));
  return true;
}

type Untold = Hold & { org_id: string; ended_by: string | null; ended_because: string | null; told_at: Date | null };
/** Brings the case record what it has not heard yet: first that the company was stopped, then that it goes on. */
export async function tellHolds(problem: (orgId: string, error: unknown) => void, orgId?: string): Promise<void> {
  const left = await forClock((q) => q<Untold>("SELECT id,org_id,because,begun_by,since,ended_by,ended_because,told_at FROM holds WHERE (told_at IS NULL OR (ended_at IS NOT NULL AND end_told_at IS NULL)) AND since>now()-interval '30 days' AND ($1::text IS NULL OR org_id=$1) ORDER BY since", [orgId ?? null]));
  for (const hold of left) {
    try {
      if (!hold.told_at) {
        await tellHold({ orgId: hold.org_id, userId: hold.begun_by }, { hold: hold.id, what: "paused", because: hold.because });
        await forService(hold.org_id, (q) => q("UPDATE holds SET told_at=now() WHERE id=$1", [hold.id]));
      }
      if (hold.ended_by) {
        await tellHold({ orgId: hold.org_id, userId: hold.ended_by }, { hold: hold.id, what: "resumed", because: hold.ended_because! });
        await forService(hold.org_id, (q) => q("UPDATE holds SET end_told_at=now() WHERE id=$1", [hold.id]));
      }
    } catch (error) {
      problem(hold.org_id, error);
    }
  }
}
