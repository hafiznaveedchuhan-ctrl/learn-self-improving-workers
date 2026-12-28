// Gives the AP worker a sign-in for one company, and retires the old one.
//   npm run provision -- --company karachi-foods --target local|staging|production
// The secret goes straight into ../worker/.env.connector (git-ignored). It is never printed.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { COMPANIES, type Company } from "../db/company-ids.ts";
import { provisionSql } from "./provision-sql.ts";

const LOCAL_D1 = "10ca1000-0000-4000-8000-000000000005"; // the local id in cloudflare.config.ts
// Its own file, so this script never opens the .env that holds your model key.
const WORKER_ENV = join(import.meta.dirname, "../../worker/.env.connector");

/** Runs the project's own cf CLI without a shell. Its output is shown only if it fails. */
export function cf(...args: string[]): string {
  const child = spawnSync(process.execPath, ["node_modules/cf/bin/cf", ...args], { encoding: "utf8", windowsHide: true });
  if (child.status !== 0) throw new Error(`cf ${args.slice(0, 3).join(" ")} failed:\n${child.stdout}\n${child.stderr}`);
  return child.stdout;
}

/** Sets values in the worker's .env.connector and leaves its other lines alone. */
function setEnv(values: Record<string, string>): void {
  const old = existsSync(WORKER_ENV) ? readFileSync(WORKER_ENV, "utf8").split(/\r?\n/) : [];
  const kept = old.filter((line) => line.trim() && !Object.keys(values).some((name) => line.startsWith(name + "=")));
  writeFileSync(WORKER_ENV, [...kept, ...Object.entries(values).map(([name, value]) => `${name}=${value}`), ""].join("\n"));
}

export async function provision(company: Company, target: { origin: string; d1: string; flags: string[] }): Promise<void> {
  const { statements, identity } = await provisionSql(company, target.origin + "/mcp");
  // The server writes its own resource row, which the new client points at, on its first request.
  const ready = await fetch(target.origin + "/.well-known/oauth-protected-resource/mcp");
  if (!ready.ok) throw new Error(`${target.origin} answered HTTP ${ready.status}. Start or deploy the connector first.`);
  cf("d1", "raw", target.d1, ...target.flags, "--batch", JSON.stringify(statements.map((sql) => ({ sql }))));
  const name = "AP_WORKER_" + company.replaceAll("-", "_").toUpperCase();
  setEnv({ CONNECTOR_URL: target.origin + "/mcp", [name + "_ID"]: identity.clientId, [name + "_SECRET"]: identity.clientSecret });
  console.log(`${company}: the worker signs in as ${identity.clientId}. Its secret is in worker/.env.connector.`);
}

export const localTarget = { origin: "http://localhost:8787", d1: LOCAL_D1, flags: ["--local"] };

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({ options: { company: { type: "string" }, target: { type: "string" }, origin: { type: "string" } } });
  const company = COMPANIES.find((c) => c === values.company);
  if (!company) throw new Error("Name one company: --company " + COMPANIES.join(" or --company "));
  if (values.target === "local") await provision(company, localTarget);
  else if (values.target === "staging" || values.target === "production") {
    const d1 = process.env[values.target === "production" ? "PROD_D1_ID" : "STAGING_D1_ID"];
    if (!d1 || !values.origin?.startsWith("https://")) throw new Error("Set the target's D1 id in the environment and pass --origin https://<the connector>.");
    await provision(company, { origin: values.origin.replace(/\/$/, ""), d1, flags: ["--mode", values.target] });
  } else throw new Error("Choose --target local, staging or production.");
}
