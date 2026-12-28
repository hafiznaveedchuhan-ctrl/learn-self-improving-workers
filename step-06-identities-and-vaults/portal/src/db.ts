import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { Who } from "./auth.ts";

export type Query = <T extends Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<T[]>;
/** "own" is one person's rows. "approvals" is a company's open runs, for its managers only. */
export type Scope = "own" | "approvals";

/** The one way to Postgres. Row-level security sees the person and company of the signed-in session, and nothing else. */
export async function forPerson<T>(who: Who, run: (q: Query) => Promise<T>, scope: Scope = "own"): Promise<T> {
  if (scope === "approvals" && who.role !== "manager") throw new Error("Only a manager has this scope.");
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 8000 });
  client.on("error", () => {}); // The query that was running reports it.
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE portal_runtime");
    await client.query("SET LOCAL search_path=portal,pg_catalog");
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.actor',$2,true),set_config('app.scope',$3,true)", [who.orgId, who.userId, scope]);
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
