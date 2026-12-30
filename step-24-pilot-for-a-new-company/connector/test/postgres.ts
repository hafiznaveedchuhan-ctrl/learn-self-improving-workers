import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { readFileSync } from "node:fs";
import { COMPANIES } from "../db/company-ids.ts";
import { seedCompany } from "../db/seed-ap.ts";
export default async function setup() {
  const db = await PGlite.create();
  await db.exec(readFileSync("db/migrations/001_inventory.sql", "utf8"));
  await db.exec(readFileSync("db/migrations/002_ap_desk.sql", "utf8"));
  await db.exec(readFileSync("db/migrations/003_supplier_text.sql", "utf8"));
  for (const company of [...COMPANIES, "multan-wholesale"])
    await db.transaction((tx) =>
      seedCompany((sql, values) => tx.query(sql, values), company),
    );
  await db.exec("SET ROLE inventory_runtime");
  const server = new PGLiteSocketServer({ db, port: 45432, host: "127.0.0.1" });
  await server.start();
  return async () => {
    await server.stop();
    await db.close();
  };
}
