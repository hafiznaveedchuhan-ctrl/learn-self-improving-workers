import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { Scope, Transact } from "./types.ts";

/** One transaction with the action layer's own role. Row-level security sees the company, the actor and the scope that the server found out. */
export const transact: Transact = async ({ orgId = "", userId = "", scope = "company" }: Scope, run) => {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 8000 });
  client.on("error", () => {}); // The query that was running reports it.
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE actions_runtime");
    await client.query("SET LOCAL search_path=actions,pg_catalog");
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.actor',$2,true),set_config('app.scope',$3,true)", [orgId, userId, scope]);
    const value = await run(async <R extends Record<string, unknown>>(sql: string, values?: unknown[]) => (await client.query<R>(sql, values)).rows);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
};
