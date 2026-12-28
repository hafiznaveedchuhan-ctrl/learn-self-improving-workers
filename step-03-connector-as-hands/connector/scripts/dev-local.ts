// The whole connector on this computer: no Neon, no deploy, no account.
//   npm run dev:local
// It starts a seeded Postgres in memory, the connector on http://localhost:8787 with a
// local D1, and gives the worker a fresh sign-in for both companies. Ctrl+C stops it all.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { COMPANIES } from "../db/company-ids.ts";
import { seedCompany } from "../db/seed-ap.ts";
import { cf, localTarget, provision } from "./provision.ts";

const PORT = 45433;
const db = await PGlite.create();
for (const file of ["001_inventory.sql", "002_ap_desk.sql"]) await db.exec(readFileSync("db/migrations/" + file, "utf8"));
for (const company of COMPANIES) await db.transaction((tx) => seedCompany((sql, values) => tx.query(sql, values), company));
await db.exec("SET ROLE inventory_runtime");
const postgres = new PGLiteSocketServer({ db, port: PORT, host: "127.0.0.1" });
await postgres.start();

if (!existsSync(".dev.vars")) {
  const secret = () => randomBytes(40).toString("hex");
  writeFileSync(".dev.vars", `BETTER_AUTH_SECRET=${secret()}\nREQUEST_STATE_KEY=${secret()}\n`);
}
cf("d1", "migrations", "apply", localTarget.d1, "--local");

const server = spawn(process.execPath, ["node_modules/cf/bin/cf", "dev"], {
  stdio: ["ignore", "inherit", "inherit"],
  windowsHide: true,
  env: {
    ...process.env,
    // PGlite checks no password; the user name only fills the URL.
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: `postgres://local:${randomBytes(8).toString("hex")}@127.0.0.1:${PORT}/postgres`,
  },
});
const stop = async (code = 0) => {
  // On Windows, kill() stops cf but not the dev server that cf started.
  if (process.platform === "win32" && server.pid) spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { windowsHide: true });
  else server.kill();
  await postgres.stop();
  await db.close();
  process.exit(code);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
server.on("exit", (code) => void stop(code ?? 1));

for (let tries = 0; ; tries++) {
  const up = await fetch(localTarget.origin + "/.well-known/oauth-protected-resource/mcp").then((r) => r.ok, () => false);
  if (up) break;
  if (tries > 90) {
    console.error("The connector did not start within 90 seconds.");
    await stop(1);
  }
  await new Promise((done) => setTimeout(done, 1000));
}
try {
  for (const company of COMPANIES) await provision(company, localTarget);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  await stop(1);
}
console.log("Ready at " + localTarget.origin + "/mcp. Leave this window open and run the worker in another one.");
