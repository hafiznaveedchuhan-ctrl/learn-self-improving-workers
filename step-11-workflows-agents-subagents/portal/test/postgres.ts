import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

export default async function setup() {
  const db = await PGlite.create();
  // The connector's tables are there too, so a test can show that the portal's role can't read them.
  for (const file of ["../connector/db/migrations/001_inventory.sql", "../connector/db/migrations/002_ap_desk.sql", "db/migrations/001_portal.sql", "db/migrations/002_inbox.sql", "db/migrations/003_results.sql", "db/migrations/004_jobs.sql", "db/migrations/005_payment_runs.sql"]) await db.exec(readFileSync(file, "utf8"));
  const server = new PGLiteSocketServer({ db, port: 45434, host: "127.0.0.1", maxConnections: 20 });
  await server.start();
  return async () => {
    await server.stop();
    await db.close();
  };
}
