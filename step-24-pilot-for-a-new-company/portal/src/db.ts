import { env } from "cloudflare:workers";
import { Client } from "pg";
import { strikesOf, wait } from "../../shared/src/faults.ts";
import { DATABASE } from "../../shared/src/on-fault.ts";
import type { Who } from "./auth.ts";

export type Query = <T extends Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<T[]>;
/** Whose rows a transaction sees: one person, or the worker itself ("service"), at one company. */
export interface Actor {
  orgId: string;
  userId: string;
}
export const SERVICE = "service";

async function transaction<T>(settings: { tenant?: string; actor?: string; scope: string; source?: string; item?: string }, run: (q: Query) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: DATABASE.connectSeconds * 1000, query_timeout: DATABASE.querySeconds * 1000 });
  client.on("error", () => {}); // The query that was running reports it.
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE portal_runtime");
    await client.query("SET LOCAL search_path=portal,pg_catalog");
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.actor',$2,true),set_config('app.scope',$3,true),set_config('app.source',$4,true),set_config('app.item',$5,true)", [settings.tenant ?? "", settings.actor ?? "", settings.scope, settings.source ?? "", settings.item ?? ""]);
    const value = await run(async <R extends Record<string, unknown>>(sql: string, values?: unknown[]) => (await client.query<R>(sql, values)).rows);
    // A drill's slow database: the work is done, and its COMMIT never comes back. Nothing of it may stay.
    if (settings.tenant && (await strikesOf(env.FAULTS)("db_slow", settings.tenant, "portal transaction"))) {
      await wait(1);
      throw new Error("Query read timeout (a fault on purpose)");
    }
    await client.query("COMMIT");
    return value;
  } catch (error) {
    // After a timeout the connection still waits for the stuck query. Closing it undoes the transaction too.
    if (!(error instanceof Error && error.message === "Query read timeout")) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/** One actor's rows. Row-level security sees the person and company that the server found out, and nothing else. */
export const forActor = <T>({ orgId, userId }: Actor, run: (q: Query) => Promise<T>) => transaction({ tenant: orgId, actor: userId, scope: "own" }, run);

/** A company's open runs too, for its managers only. The answers to actions are in the action layer, not here. */
export async function forManager<T>(who: Who, run: (q: Query) => Promise<T>): Promise<T> {
  if (who.role !== "manager") throw new Error("Only a manager has this scope.");
  return transaction({ tenant: who.orgId, actor: who.userId, scope: "approvals" }, run);
}

/** What waits for the person who answers for one memory: a company's manager, or Stockroom's owner for the shared layer. */
export async function forApprover<T>(who: Who, run: (q: Query) => Promise<T>): Promise<T> {
  if (who.role !== "manager" && who.role !== "owner") throw new Error("Only a manager has this scope.");
  return transaction({ tenant: who.orgId, actor: who.userId, scope: "approvals" }, run);
}

/** One actor's rows, and the month's sum of the whole company. Only budget.ts uses it, and it hands out sums, never another person's run. */
export const forBudget = <T>({ orgId, userId }: Actor, run: (q: Query) => Promise<T>) => transaction({ tenant: orgId, actor: userId, scope: "budget" }, run);

/** Publishes one memory: a company's own, or the shared layer. Only memory.ts uses it, and no run's work goes through it. */
export const forPublisher = <T>(owner: string, run: (q: Query) => Promise<T>) => transaction({ tenant: owner, scope: "publish" }, run);

/** The finished work of one company, for its dream. Only dreams.ts uses it. Nobody is the actor: a dream writes no run, no flag and no memory. */
export const forDreamer = <T>(orgId: string, run: (q: Query) => Promise<T>) => transaction({ tenant: orgId, scope: "dream" }, run);

/** The promotion protocol's own work, for the company whose dream proposed the lesson. Only promotions.ts uses it. It answers for nobody and publishes nothing. */
export const forProtocol = <T>(orgId: string, run: (q: Query) => Promise<T>) => transaction({ tenant: orgId, scope: "promote" }, run);

/** The weekly sample of one company's closed invoices, and what follows a finding. Only review-sample.ts, reviews.ts and judge.ts use it. */
export const forSampler = <T>(orgId: string, run: (q: Query) => Promise<T>) => transaction({ tenant: orgId, scope: "sample" }, run);

/**
 * A reviewer of Stockroom. No company is named: without an item they see the open rows of the queue, and with one they see
 * the file and the verdict of its document, while it is open. Only reviews.ts uses it.
 */
export async function forReviewer<T>(who: Who, item: string, run: (q: Query) => Promise<T>): Promise<T> {
  if (who.role !== "reviewer") throw new Error("Only a reviewer has this scope.");
  return transaction({ actor: who.userId, scope: "review", item }, run);
}

/**
 * An operator of Stockroom's service. They see how the service of every company is, stop and start its worker and open
 * incidents. No row of a company's work is in this scope. Only holds.ts and service-desk.ts use it.
 */
export async function forOperator<T>(who: Who, run: (q: Query) => Promise<T>): Promise<T> {
  if (who.role !== "operator") throw new Error("Only an operator has this scope.");
  return transaction({ actor: who.userId, scope: "operate" }, run);
}

/** The slo job's measurement of one company, and what the case record was told about its holds. Only slo.ts and holds.ts use it. */
export const forService = <T>(orgId: string, run: (q: Query) => Promise<T>) => transaction({ tenant: orgId, scope: "service" }, run);

/** The clock reads across companies: when each one's morning is, and what was left lying. It can write nothing. */
export const forClock = <T>(run: (q: Query) => Promise<T>) => transaction({ scope: "clock" }, run);

/** The one company of a webhook's proved sender. */
export const forSender = <T>(source: string, run: (q: Query) => Promise<T>) => transaction({ scope: "webhook", source }, run);
