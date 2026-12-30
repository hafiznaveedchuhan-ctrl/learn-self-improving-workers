import { env } from "cloudflare:workers";
import { z } from "zod";
import { CHECK_SECONDS } from "./config.ts";
import { forActor, forClock, type Actor, type Query } from "./db.ts";

/** What every message carries: for whom the work is, which event it is, and one id to follow it by. */
export const envelope = { orgId: z.string().min(1), userId: z.string().min(1), requestId: z.uuid(), caseId: z.string().min(1) };
/** "start" begins the run of an event. "check" is the outer loop's next look at a run. */
export const Message = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("start"), ...envelope }),
  z.strictObject({ kind: z.literal("check"), ...envelope, runId: z.uuid(), tries: z.int().min(0) }),
]);
export type Message = z.infer<typeof Message>;

export interface NewEvent {
  key: string;
  trigger: string;
  requestId: string;
  invoice?: string;
  contentHash?: string;
}

/** False when this event, or the same document with the same content, is remembered already. */
export const rememberEvent = (actor: Actor, event: NewEvent): Promise<boolean> => forActor(actor, (q) => rememberIn(q, actor.userId, event));

/** The same inside a transaction of the caller's. The worker wakes as `runAs`. */
export async function rememberIn(q: Query, runAs: string, event: NewEvent): Promise<boolean> {
  const added = await q("INSERT INTO inbox_events(event_key,run_as,trigger,invoice,content_hash,request_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING event_key", [event.key, runAs, event.trigger, event.invoice ?? null, event.contentHash ?? null, event.requestId]);
  return added.length > 0;
}

/** Puts a remembered event on the queue. If this stops halfway, the clock does it again, and the run still starts once. */
export async function queueEvent(actor: Actor, key: string, requestId: string): Promise<void> {
  await env.AP_INBOX.send({ kind: "start", orgId: actor.orgId, userId: actor.userId, requestId, caseId: key } satisfies Message);
  await forActor(actor, (q) => q("UPDATE inbox_events SET queued_at=now() WHERE org_id=$1 AND event_key=$2", [actor.orgId, key]));
}

/** The company is paused. The clock queues the event again when it is not. */
export const holdEvent = (actor: Actor, key: string) => forActor(actor, (q) => q("UPDATE inbox_events SET queued_at=NULL WHERE org_id=$1 AND event_key=$2", [actor.orgId, key]));

/**
 * Queues what was left lying, the oldest first: an event that never reached the queue, or one that waited for the end of a
 * pause or of a hold. While Stockroom holds a company none of its events is queued. With `orgId` it is one company's turn, at once.
 */
export async function queueWaiting(problem: (orgId: string, error: unknown) => void, orgId?: string): Promise<void> {
  const events = await forClock((q) =>
    q<{ org_id: string; run_as: string; event_key: string; request_id: string }>(
      `SELECT org_id,run_as,event_key,request_id FROM inbox_events WHERE queued_at IS NULL AND (org_id=$1 OR ($1::text IS NULL AND received_at<now()-interval '1 minute'))
        AND org_id NOT IN (SELECT org_id FROM holds WHERE ended_at IS NULL) AND (event_key LIKE 'dream:%' OR org_id NOT IN (SELECT org_id FROM pauses)) ORDER BY received_at,event_key`,
      [orgId ?? null],
    ));
  for (const e of events) await queueEvent({ orgId: e.org_id, userId: e.run_as }, e.event_key, e.request_id).catch((error: unknown) => problem(e.org_id, error));
}

/** For the service levels: each invoice that a sender announced, and when. */
export const arrivalsIn = (q: Query, orgId: string, since: Date) =>
  q<{ id: string; document: string | null; from: Date }>("SELECT event_key AS id,invoice AS document,received_at AS from FROM inbox_events WHERE org_id=$1 AND received_at>=$2 AND event_key LIKE 'invoice:%' AND invoice IS NOT NULL", [orgId, since]);
/** What waits in a company's inbox. A dream makes nobody wait. */
export const inboxFacts = async (q: Query, orgId: string): Promise<{ waiting: number; oldest: Date | null }> =>
  (await q<{ waiting: number; oldest: Date | null }>("SELECT count(*)::int AS waiting,min(received_at) AS oldest FROM inbox_events WHERE org_id=$1 AND queued_at IS NULL AND event_key NOT LIKE 'dream:%'", [orgId]))[0]!;

export async function queueCheck(actor: Actor, run: { id: string; requestId: string; caseId: string }, tries = 0): Promise<void> {
  await env.AP_INBOX.send({ kind: "check", orgId: actor.orgId, userId: actor.userId, requestId: run.requestId, caseId: run.caseId, runId: run.id, tries } satisfies Message, { delaySeconds: CHECK_SECONDS });
}
