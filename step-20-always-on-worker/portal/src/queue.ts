import { env } from "cloudflare:workers";
import { z } from "zod";
import { CHECK_SECONDS } from "./config.ts";
import { forActor, type Actor, type Query } from "./db.ts";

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

export async function queueCheck(actor: Actor, run: { id: string; requestId: string; caseId: string }, tries = 0): Promise<void> {
  await env.AP_INBOX.send({ kind: "check", orgId: actor.orgId, userId: actor.userId, requestId: run.requestId, caseId: run.caseId, runId: run.id, tries } satisfies Message, { delaySeconds: CHECK_SECONDS });
}
