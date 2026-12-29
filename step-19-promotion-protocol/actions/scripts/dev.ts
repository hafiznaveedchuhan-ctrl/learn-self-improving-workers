// The action layer on this computer, at http://localhost:8791, with a mocked accounting system at :8792.
// Start connector/ (npm run dev:local) first, and agent/ and portal/ after this: they read their keys from here.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { startAccounting } from "./fake-accounting.ts";

const ROOT = join(import.meta.dirname, "..");
const file = join(ROOT, ".dev.vars");
const kept = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
const vars = Object.fromEntries(["HOST_ACTIONS_KEY", "PORTAL_ACTIONS_KEY", "ACCOUNTING_KEY"].map((name) => [name, kept[name] || randomBytes(32).toString("hex")]));
writeFileSync(file, Object.entries(vars).map(([name, value]) => `${name}=${value}\n`).join(""));

startAccounting(vars.ACCOUNTING_KEY!);
const server = spawn(process.execPath, [join(ROOT, "node_modules/cf/bin/cf"), "dev"], {
  cwd: ROOT,
  stdio: "inherit",
  windowsHide: true,
  env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: `postgres://local:${randomBytes(8).toString("hex")}@127.0.0.1:45433/postgres` },
});
server.on("exit", (code) => process.exit(code ?? 0));
process.on("SIGINT", () => {
  // On Windows, kill() stops cf but not the dev server that cf started.
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { windowsHide: true });
  else server.kill();
});
