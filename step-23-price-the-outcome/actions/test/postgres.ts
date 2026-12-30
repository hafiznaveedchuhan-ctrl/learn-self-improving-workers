import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { COMPANIES } from "../../connector/db/company-ids.ts";
import { seedCompany } from "../../connector/db/seed-ap.ts";

export default async function setup() {
  const db = await PGlite.create();
  for (const folder of ["../connector/db/migrations", "db/migrations"]) for (const file of readdirSync(folder).sort()) await db.exec(readFileSync(`${folder}/${file}`, "utf8"));
  for (const company of COMPANIES) await db.transaction((tx) => seedCompany((sql, values) => tx.query(sql, values), company));
  const server = new PGLiteSocketServer({ db, port: Number(process.env.PG_PORT ?? 45435), host: "127.0.0.1", maxConnections: 20 });
  await server.start();
  return async () => {
    await server.stop();
    await db.close();
  };
}
