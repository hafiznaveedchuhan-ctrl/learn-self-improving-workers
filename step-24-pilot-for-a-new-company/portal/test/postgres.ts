import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { COMPANIES, orgIdOf } from "../../connector/db/company-ids.ts";
import { seedCompany } from "../../connector/db/seed-ap.ts";
import { readCompanyFile } from "../../scripts/company-file.ts";
import { applyPolicies } from "../../actions/scripts/company-policies.ts";

const MIGRATIONS = [
  ...["001_inventory", "002_ap_desk", "003_supplier_text"].map((name) => `../connector/db/migrations/${name}.sql`),
  ...["001_portal", "002_inbox", "003_results", "004_jobs", "005_payment_runs", "006_action_layer", "007_budgets", "008_files", "009_pauses", "010_memory", "011_dreams", "012_promotions", "013_always_on", "014_reviews", "015_service", "016_disputes"].map((name) => `db/migrations/${name}.sql`),
  ...["001_actions", "002_first_policies", "003_files", "004_corrections", "005_turns", "006_reviews", "007_service", "008_billing"].map((name) => `../actions/db/migrations/${name}.sql`),
];
// One suite in parts, side by side, needs a port for each: PG_PORT=45444 npx vitest run --shard=2/3
export default async function setup() {
  const db = await PGlite.create();
  // The other parts' tables are there too: the tests run the real action layer, and show that the portal's role can't read either.
  for (const file of MIGRATIONS) await db.exec(readFileSync(file, "utf8"));
  // The third company comes in by data alone, as scripts/onboard.ts does it: its records, and the policies of its file.
  for (const company of [...COMPANIES, "multan-wholesale"]) await db.transaction((tx) => seedCompany((sql, values) => tx.query(sql, values), company));
  const multan = readCompanyFile("multan-wholesale");
  await db.transaction((tx) => applyPolicies(async <T extends Record<string, unknown>>(sql: string, values?: unknown[]) => (await tx.query<T>(sql, values)).rows, orgIdOf(multan.company), multan.policies));
  const server = new PGLiteSocketServer({ db, port: Number(process.env.PG_PORT ?? 45434), host: "127.0.0.1", maxConnections: 20 });
  await server.start();
  return async () => {
    await server.stop();
    await db.close();
  };
}
