// The host on this computer, at http://localhost:8788. Start connector/ (npm run dev:local) and actions/ (npm run dev) first.
// The model key stays in the .env it came from: the host reads it from this process, and no file gets a copy.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { join } from "node:path";
import { readFiles, ROOT } from "./files.ts";

const { provider } = readFiles().agent.models.triage;
const keyName = provider === "groq" ? "GROQ_API_KEY" : "ANTHROPIC_API_KEY";
const key = process.env[keyName];
if (!key || key.startsWith("your-")) throw new Error(`${keyName} is missing from .env.`);
if (existsSync(join(ROOT, ".dev.vars"))) throw new Error("Delete agent/.dev.vars: with it, the host would not read the key from this process.");

// Kept between starts: the portal uses the same operator key, and the vaults are encrypted with VAULT_KEY.
const file = join(ROOT, ".env.host");
const kept = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
const fresh = () => randomBytes(32).toString("hex");
const { OPERATOR_KEY = fresh(), VAULT_KEY = fresh() } = kept;
writeFileSync(file, `AGENT_HOST_URL=http://localhost:8788\nOPERATOR_KEY=${OPERATOR_KEY}\nVAULT_KEY=${VAULT_KEY}\n`);
const actions = join(ROOT, "../actions/.dev.vars");
const HOST_ACTIONS_KEY = existsSync(actions) ? parseEnv(readFileSync(actions, "utf8")).HOST_ACTIONS_KEY : undefined;
if (!HOST_ACTIONS_KEY) throw new Error('The action layer has no key yet. Run "npm run dev" in actions/ first.');
const server = spawn(process.execPath, [join(ROOT, "node_modules/cf/bin/cf"), "dev"], { cwd: ROOT, stdio: "inherit", windowsHide: true, env: { ...process.env, MODEL_API_KEY: key, OPERATOR_KEY, VAULT_KEY, HOST_ACTIONS_KEY } });
server.on("exit", (code) => process.exit(code ?? 0));
process.on("SIGINT", () => {
  // On Windows, kill() stops cf but not the dev server that cf started.
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { windowsHide: true });
  else server.kill();
});
