// Owner-only setup of a Neon branch. The connection comes from the git-ignored
// .env.inventory: INVENTORY_OWNER_URL, INVENTORY_BRANCH and INVENTORY_EXPECTED_HOST.
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { COMPANIES, orgIdOf } from "../db/company-ids.ts";
import { seedCompany } from "../db/seed-ap.ts";

const mode = process.argv[2] ?? "";
const url = process.env.INVENTORY_OWNER_URL;
const branch = process.env.INVENTORY_BRANCH ?? "";
const host = url ? new URL(url).hostname : "";
if (
  !url ||
  !/^step-(0[3-9]|1\d|2[0-4])(-staging)?$/.test(branch) ||
  host !== process.env.INVENTORY_EXPECTED_HOST ||
  !host.endsWith(".neon.tech") ||
  host.includes("-pooler") ||
  !["check", "migrate", "seed"].includes(mode)
)
  throw Error("Check .env.inventory: a step branch, its direct (not pooled) Neon host and the owner URL. Then choose check, migrate or seed.");

// Each file is one transaction. The table or the constraint that it adds shows whether it already ran.
const migrations = [
  ["001_inventory.sql", "inventory.company_settings"],
  ["002_ap_desk.sql", "inventory.supplier_invoices"],
  ["003_supplier_text.sql", "sku_is_a_code"],
] as const;

const db = new Client({ connectionString: url });
try {
  await db.connect();
  if (mode === "migrate") {
    for (const [file, adds] of migrations) {
      const { rows } = await db.query("select coalesce(to_regclass($1)::text,(select conname::text from pg_constraint where conname=$1)) as found", [adds]);
      if (rows[0].found) console.log(file + " already applied");
      else {
        await db.query(readFileSync("db/migrations/" + file, "utf8"));
        console.log(file + " applied");
      }
    }
  }
  if (mode === "seed") {
    await db.query("begin");
    for (const company of COMPANIES) {
      await db.query("select set_config('app.tenant_id',$1,true)", [orgIdOf(company)]);
      const { rowCount } = await db.query("select 1 from inventory.supplier_invoices where org_id=$1 limit 1", [orgIdOf(company)]);
      if (rowCount) console.log(company + " already has documents, left as it is");
      else await seedCompany((sql, values) => db.query(sql, values), company);
    }
    await db.query("commit");
  }
  console.log(`Finished ${mode} on ${branch}`);
} catch (error) {
  // The driver's message can name the statement, never the password.
  console.error(`The ${mode} on ${branch} failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
