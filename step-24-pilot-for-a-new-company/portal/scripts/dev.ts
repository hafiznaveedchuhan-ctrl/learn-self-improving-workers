// The portal on this computer, at http://localhost:8789. Start connector/ (npm run dev:local), actions/ and agent/ (npm run dev) first.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

const ROOT = join(import.meta.dirname, "..");
const read = (file: string, first: string) => {
  if (!existsSync(join(ROOT, file))) throw new Error(`${file} is missing. ${first}`);
  return parseEnv(readFileSync(join(ROOT, file), "utf8"));
};
const vars = read(".dev.vars", 'Run "npm run dev:local" in connector/ first.');
const { OPERATOR_KEY } = read("../agent/.env.host", 'Run "npm run dev" in agent/ first.');
const { PORTAL_ACTIONS_KEY } = read("../actions/.dev.vars", 'Run "npm run dev" in actions/ first.');
if (!vars.CONNECTOR_CLIENT_SECRET) throw new Error('Wait until the connector says "Ready", then start again.');
const REGRESSION_KEY = vars.REGRESSION_KEY || randomBytes(32).toString("hex");
const JUDGE_KEY = vars.JUDGE_KEY || randomBytes(32).toString("hex");
// For "npm run regression" in evals/, which gets no other key of the portal.
writeFileSync(join(ROOT, ".env.regression"), `PORTAL_URL=http://localhost:8789\nREGRESSION_KEY=${REGRESSION_KEY}\n`);
// For "npm run judge:reviews" there, in the same way.
writeFileSync(join(ROOT, ".env.judge"), `PORTAL_URL=http://localhost:8789\nJUDGE_KEY=${JUDGE_KEY}\n`);
writeFileSync(join(ROOT, ".dev.vars"), Object.entries({ WEBHOOK_SIGNING_SECRET: randomBytes(32).toString("hex"), ...vars, REGRESSION_KEY, JUDGE_KEY, OPERATOR_KEY, PORTAL_ACTIONS_KEY }).map(([name, value]) => `${name}=${value}\n`).join(""));

const server = spawn(process.execPath, [join(ROOT, "node_modules/cf/bin/cf"), "dev"], {
  cwd: ROOT,
  stdio: "inherit",
  windowsHide: true,
  // The connector's dev:local runs this Postgres. It checks no password.
  env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: `postgres://local:${randomBytes(8).toString("hex")}@127.0.0.1:45433/postgres` },
});
server.on("exit", (code) => process.exit(code ?? 0));
process.on("SIGINT", () => {
  // On Windows, kill() stops cf but not the dev server that cf started.
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { windowsHide: true });
  else server.kill();
});
