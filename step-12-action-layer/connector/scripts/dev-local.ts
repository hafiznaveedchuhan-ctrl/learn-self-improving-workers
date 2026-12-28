// The whole connector on this computer: no Neon, no deploy, no account.
//   npm run dev:local
//   npm run dev:local -- --month-end     Karachi Foods has the 600 invoices of a month's end instead of step 1's 15
// It starts a seeded Postgres in memory, the connector on http://localhost:8787 with a
// local D1, and gives the worker, the portal and two people per company a fresh sign-in. Ctrl+C stops it all.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { COMPANIES } from "../db/company-ids.ts";
import { monthEnd } from "../db/month-end.ts";
import { seedCompany, seedData } from "../db/seed-ap.ts";
import { cf, LOCAL_STATE, localTarget, provisionPeople, provisionPortal, provisionWorker, setEnv } from "./provision.ts";

const PORT = 45433;
const PORTAL_URL = "http://localhost:8789";
const db = await PGlite.create();
// One Postgres for the whole step. Every part keeps its own migrations and its own role.
for (const folder of ["db/migrations", "../portal/db/migrations", "../actions/db/migrations"]) {
  if (existsSync(folder)) for (const file of readdirSync(folder).sort()) await db.exec(readFileSync(folder + "/" + file, "utf8"));
}
const big = process.argv.includes("--month-end") ? monthEnd() : undefined;
for (const company of COMPANIES)
  await db.transaction((tx) => {
    const run = (sql: string, values: unknown[]) => tx.query(sql, values);
    return big?.data.company === company ? seedData(run, big.data) : seedCompany(run, company);
  });
const postgres = new PGLiteSocketServer({ db, port: PORT, host: "127.0.0.1", maxConnections: 20 });
await postgres.start();

const secret = () => randomBytes(40).toString("hex");
if (!existsSync(".dev.vars")) writeFileSync(".dev.vars", `BETTER_AUTH_SECRET=${secret()}\nREQUEST_STATE_KEY=${secret()}\n`);
if (!existsSync("../portal/.dev.vars")) setEnv("portal/.dev.vars", { BETTER_AUTH_SECRET: secret(), CONNECT_STATE_KEY: secret() });
cf("d1", "migrations", "apply", localTarget.d1, "--local", "--persist-to", LOCAL_STATE);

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
  await provisionPortal(PORTAL_URL, localTarget);
  for (const company of COMPANIES) {
    await provisionWorker(company, localTarget);
    await provisionPeople(company, localTarget);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  await stop(1);
}
console.log("Ready at " + localTarget.origin + "/mcp. Leave this window open and start agent/ and portal/ in two others.");
