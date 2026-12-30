import { DurableObject, exports } from "cloudflare:workers";
import { closeTurns, openTurns } from "./actions.ts";
import { LEASE_MINUTES } from "./config.ts";
import type { Actor } from "./db.ts";
import { HostError } from "./host.ts";
import { queueEvent, rememberEvent } from "./queue.ts";

// One writer for each case. A run takes a document's lease before it works on it, and gives it back at the end. A run that
// dies keeps it until it expires. The object also has the case's one timer. It starts no run: an alarm only puts an event
// into the company's inbox, and the inbox asks for the lease like everybody else.

interface Lease {
  /** Null when nobody has the case. */
  run: string | null;
  /** Grows with every new holder. The action layer refuses a run whose number is not the newest. */
  fence: number;
  until: number;
}
/** An event that waits until the case is free. It is in the company's inbox already. */
interface Waiting extends Actor {
  key: string;
  requestId: string;
}
/** An event that is not there yet. Whoever's run set the timer is the one it will wake the worker as. */
export interface Reminder extends Waiting {
  document: string;
  trigger: string;
  at: number;
}
const TRY_AGAIN_MS = 60_000;

export class CaseLease extends DurableObject<Env> {
  private readonly kv = this.ctx.storage.kv;

  /** Null while another run has the case. Asking again makes the same lease longer. `renew` never begins a new one. */
  take(run: string, renew = false): { fence: number; until: number } | null {
    const now = Date.now();
    const lease = this.kv.get<Lease>("lease");
    const own = lease?.run === run;
    if (!own && (renew || (lease?.run && lease.until > now))) return null;
    // The clock is in the number, so it also grows when this object has lost its storage.
    const next: Lease = { run, fence: own ? lease.fence : Math.max(now, (lease?.fence ?? 0) + 1), until: now + LEASE_MINUTES * 60_000 };
    this.kv.put("lease", next);
    return { fence: next.fence, until: next.until };
  }

  /** Ends this run's lease. Another run's stays as it is. */
  async release(run: string): Promise<void> {
    const lease = this.kv.get<Lease>("lease");
    if (lease?.run !== run) return;
    this.kv.put("lease", { ...lease, run: null } satisfies Lease);
    await this.arm();
  }

  async whenFree(event: Waiting): Promise<void> {
    this.kv.put(`waiting:${event.key}`, event);
    await this.arm();
  }

  /** One timer for each case, the one that is due first. Otherwise every morning's run would put a timer off, and none would ever ring. */
  async remind(reminder: Reminder): Promise<void> {
    const old = this.kv.get<Reminder>("reminder");
    if (old && old.key !== reminder.key && old.at <= reminder.at) return;
    this.kv.put("reminder", reminder);
    await this.arm();
  }

  override async alarm(): Promise<void> {
    try {
      const reminder = this.kv.get<Reminder>("reminder");
      if (reminder && reminder.at <= Date.now()) {
        await rememberEvent(reminder, { key: reminder.key, trigger: reminder.trigger, requestId: reminder.requestId, invoice: reminder.document });
        await queueEvent(reminder, reminder.key, reminder.requestId);
        // A newer timer may have come while this one was written.
        if (this.kv.get<Reminder>("reminder")?.key === reminder.key) this.kv.delete("reminder");
      }
      if (this.busyUntil() === undefined)
        for (const [name, event] of [...this.kv.list<Waiting>({ prefix: "waiting:" })]) {
          await queueEvent(event, event.key, event.requestId);
          this.kv.delete(name);
        }
      await this.arm();
    } catch (error) {
      // Cloudflare gives up after six tries. This alarm never does, because nothing else knows of a timer.
      console.error(JSON.stringify({ case_alarm: "failed", error: error instanceof Error ? error.name : "unknown" }));
      await this.ctx.storage.setAlarm(Date.now() + TRY_AGAIN_MS);
    }
  }

  private busyUntil(): number | undefined {
    const lease = this.kv.get<Lease>("lease");
    return lease?.run && lease.until > Date.now() ? lease.until : undefined;
  }

  /** An object has one alarm, so it is always set for what comes first. */
  private async arm(): Promise<void> {
    const reminder = this.kv.get<Reminder>("reminder");
    const waits = [...this.kv.list({ prefix: "waiting:", limit: 1 })].length > 0;
    const times = [...(reminder ? [reminder.at] : []), ...(waits ? [this.busyUntil() ?? Date.now()] : [])];
    if (times.length > 0) await this.ctx.storage.setAlarm(Math.min(...times));
    else await this.ctx.storage.deleteAlarm();
  }
}

/** The tenant helper: the only place that names a case. The company comes from the server, never from an event's words. */
const caseOf = ({ orgId }: Actor, document: string) => exports.CaseLease.getByName(`org:${orgId}:case:${document}`);

/** Leases asked for side by side. */
const AT_ONCE = 50;
async function each<T>(documents: readonly string[], work: (document: string) => Promise<T>): Promise<T[]> {
  const done: T[] = [];
  for (let i = 0; i < documents.length; i += AT_ONCE) done.push(...(await Promise.all(documents.slice(i, i + AT_ONCE).map(work))));
  return done;
}

/** For the inbox, before a run is made: true when this run has the case of its event. */
export const takeCase = async (actor: Actor, run: string, document: string): Promise<boolean> => (await caseOf(actor, document).take(run)) !== null;

/** Takes these cases for a run, and tells the action layer. Answers with the ones that it has now. Asking again changes nothing. */
export async function takeCases(actor: Actor, run: string, documents: readonly string[], { renew = false } = {}): Promise<string[]> {
  const turns = (await each(documents, async (document) => ({ document, lease: await caseOf(actor, document).take(run, renew) }))).flatMap(({ document, lease }) => (lease ? [{ document, fence: lease.fence, until: new Date(lease.until).toISOString() }] : []));
  return openTurns(actor, run, turns);
}

/** Gives a run's cases back. It never throws: what is left ends by itself when the lease expires. */
export async function giveBack(actor: Actor, run: string, documents: readonly string[]): Promise<void> {
  if (documents.length === 0) return;
  try {
    // The leases first: they need no other service, so the next run can start also while the action layer is away.
    await each(documents, (document) => caseOf(actor, document).release(run));
    await closeTurns(actor, run);
  } catch (error) {
    console.error(JSON.stringify({ run, not_given_back: error instanceof HostError ? error.status : error instanceof Error ? error.name : "unknown" }));
  }
}

/** Puts a held event back into the inbox as soon as nobody works on this case. */
export const whenFree = (actor: Actor, document: string, event: { key: string; requestId: string }): Promise<void> => caseOf(actor, document).whenFree({ orgId: actor.orgId, userId: actor.userId, ...event });

/** Sets the case's timer, unless one is due sooner. When it is due, the worker wakes as the actor of the run that set it. */
export const remind = (actor: Actor, reminder: Omit<Reminder, keyof Actor>): Promise<void> => caseOf(actor, reminder.document).remind({ orgId: actor.orgId, userId: actor.userId, ...reminder });
