// A fresh Postgres for one run of one case, with the connector's own migrations, seed code and queries.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { recordsFrom, type Records } from "../../agent/src/records.ts";
import type { WorkerTool } from "../../agent/src/tools.ts";
import { COMPANIES, orgIdOf } from "../../connector/db/company-ids.ts";
import { readCompany, seedCompany, seedData, type CompanyData } from "../../connector/db/seed-ap.ts";
import { AP_TOOLS, apTools, descriptionOf, type ApToolName } from "../../connector/src/ap-tools.ts";
import { companyData, EVALS, type EvalCase } from "./cases.ts";

export interface World {
  tools: WorkerTool[];
  records: Records;
  /** Words that only the other company's records hold. */
  foreign: string[];
  close(): Promise<void>;
}

let template: Promise<PGlite> | undefined;
/** Migrated once. Every run works in its own copy. */
const migrated = () =>
  (template ??= (async () => {
    const db = await PGlite.create();
    const folder = join(EVALS, "../connector/db/migrations");
    for (const file of readdirSync(folder).sort()) await db.exec(readFileSync(join(folder, file), "utf8"));
    return db;
  })());

export const openWorld = (c: EvalCase): Promise<World> => openWorldOf(companyData(c));

export async function openWorldOf(data: CompanyData): Promise<World> {
  const db = (await (await migrated()).clone()) as PGlite;
  const other = COMPANIES.find((company) => company !== data.company)!;
  await db.transaction((tx) => seedData((sql, values) => tx.query(sql, values), data));
  // The other company's records are in the same tables, so a leak would show.
  await db.transaction((tx) => seedCompany((sql, values) => tx.query(sql, values), other));

  const call = (name: ApToolName, input: unknown): Promise<unknown> => {
    const tool = apTools[name];
    const parsed = z.strictObject(tool.input as z.ZodRawShape).safeParse(input ?? {});
    if (!parsed.success) throw new Error(`Invalid input for ${name}: ${z.prettifyError(parsed.error)}`);
    // The same role, search path and tenant setting as forTenant() in connector/src/tenant.ts.
    return db.transaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE inventory_runtime; SET LOCAL search_path=inventory,pg_catalog");
      await tx.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.actor','eval',true)", [orgIdOf(data.company)]);
      return tool.read(async <T extends Record<string, unknown>>(sql: string, values?: unknown[]) => (await tx.query<T>(sql, values)).rows, parsed.data as never);
    });
  };
  return {
    tools: AP_TOOLS.map((name) => {
      const { $schema: _, ...input_schema } = z.toJSONSchema(z.strictObject(apTools[name].input as z.ZodRawShape), { io: "input" });
      return { definition: { name, description: descriptionOf(name), input_schema: input_schema as WorkerTool["definition"]["input_schema"] }, run: async (input) => JSON.stringify(await call(name, input)) };
    }),
    records: recordsFrom((name, input) => call(name as ApToolName, input)),
    foreign: readCompany(other).suppliers.map((s) => s.name),
    close: () => db.close(),
  };
}
