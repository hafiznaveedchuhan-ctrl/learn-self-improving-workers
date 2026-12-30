import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { COMPANIES, orgIdOf } from "../../connector/db/company-ids.ts";
import { seedCompany } from "../../connector/db/seed-ap.ts";
import { readCompanyFile } from "../../scripts/company-file.ts";
import { applyPolicies } from "../scripts/company-policies.ts";

export default async function setup() {
  const db = await PGlite.create();
  for (const folder of ["../connector/db/migrations", "db/migrations"]) for (const file of readdirSync(folder).sort()) await db.exec(readFileSync(`${folder}/${file}`, "utf8"));
  // The third company comes in by data alone, as scripts/onboard.ts does it: its records, and the policies of its file.
  for (const company of [...COMPANIES, "multan-wholesale"]) await db.transaction((tx) => seedCompany((sql, values) => tx.query(sql, values), company));
  const multan = readCompanyFile("multan-wholesale");
  await db.transaction((tx) => applyPolicies(async <T extends Record<string, unknown>>(sql: string, values?: unknown[]) => (await tx.query<T>(sql, values)).rows, orgIdOf(multan.company), multan.policies));
  const server = new PGLiteSocketServer({ db, port: Number(process.env.PG_PORT ?? 45435), host: "127.0.0.1", maxConnections: 20 });
  await server.start();
  return async () => {
    await server.stop();
    await db.close();
  };
}
