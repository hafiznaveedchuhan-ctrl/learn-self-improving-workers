import { env } from "cloudflare:workers";
import { Client } from "pg";
import { strikesOf, wait } from "../../shared/src/faults.ts";
import { DATABASE } from "../../shared/src/on-fault.ts";
import type { Scope, Transact } from "./types.ts";

/** One transaction with the action layer's own role. Row-level security sees the company, the actor and the scope that the server found out. */
export const transact: Transact = async ({ orgId = "", userId = "", scope = "company" }: Scope, run) => {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: DATABASE.connectSeconds * 1000, query_timeout: DATABASE.querySeconds * 1000 });
  client.on("error", () => {}); // The query that was running reports it.
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE actions_runtime");
    await client.query("SET LOCAL search_path=actions,pg_catalog");
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.actor',$2,true),set_config('app.scope',$3,true)", [orgId, userId, scope]);
    const value = await run(async <R extends Record<string, unknown>>(sql: string, values?: unknown[]) => (await client.query<R>(sql, values)).rows);
    // A drill's slow database: the work is done, and its COMMIT never comes back. Nothing of it may stay.
    if (orgId && (await strikesOf(env.FAULTS)("db_slow", orgId, "actions transaction"))) {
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
};
