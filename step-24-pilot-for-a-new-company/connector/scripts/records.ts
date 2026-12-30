// Loads the made-up business records of one company, db/ap-data/<company>.json, into the Postgres on this computer. A real
// company brings its own records, so there is no other target.
//   npm run records -- multan-wholesale
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { isCompanyName } from "../../shared/src/company-file.ts";
import { orgIdOf, type Company } from "../db/company-ids.ts";
import { seedCompany } from "../db/seed-ap.ts";

export async function loadRecords(company: Company): Promise<boolean> {
  const db = new Client({ connectionString: "postgres://local:none@127.0.0.1:45433/postgres" });
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id',$1,true)", [orgIdOf(company)]);
    const { rowCount } = await db.query("SELECT 1 FROM inventory.supplier_invoices WHERE org_id=$1 LIMIT 1", [orgIdOf(company)]);
    if (!rowCount) await seedCompany((sql, values) => db.query(sql, values), company);
    await db.query("COMMIT");
    return !rowCount;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const company = process.argv[2] ?? "";
  if (!isCompanyName(company)) throw new Error("Name one company, such as multan-wholesale.");
  console.log(`${company}: ${(await loadRecords(company)) ? "its made-up records are loaded" : "has records already, left as they are"}.`);
}
