import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { Who } from "./auth.ts";

export type Query = <T extends Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<T[]>;
/** Whose rows a transaction sees: one person, or the worker itself ("service"), at one company. */
export interface Actor {
  orgId: string;
  userId: string;
}
export const SERVICE = "service";

async function transaction<T>(settings: { tenant?: string; actor?: string; scope: string; source?: string }, run: (q: Query) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 8000 });
  client.on("error", () => {}); // The query that was running reports it.
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE portal_runtime");
    await client.query("SET LOCAL search_path=portal,pg_catalog");
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.actor',$2,true),set_config('app.scope',$3,true),set_config('app.source',$4,true)", [settings.tenant ?? "", settings.actor ?? "", settings.scope, settings.source ?? ""]);
    const value = await run(async <R extends Record<string, unknown>>(sql: string, values?: unknown[]) => (await client.query<R>(sql, values)).rows);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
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

/** One actor's rows, and the month's sum of the whole company. Only budget.ts uses it, and it hands out sums, never another person's run. */
export const forBudget = <T>({ orgId, userId }: Actor, run: (q: Query) => Promise<T>) => transaction({ tenant: orgId, actor: userId, scope: "budget" }, run);

/** The clock reads across companies: when each one's morning is, and what was left lying. It can write nothing. */
export const forClock = <T>(run: (q: Query) => Promise<T>) => transaction({ scope: "clock" }, run);

/** The one company of a webhook's proved sender. */
export const forSender = <T>(source: string, run: (q: Query) => Promise<T>) => transaction({ scope: "webhook", source }, run);
