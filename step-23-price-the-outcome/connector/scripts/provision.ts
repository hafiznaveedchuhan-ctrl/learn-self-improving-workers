// Gives the worker a sign-in for one company, the portal its sign-in client, or a company its people.
//   npm run provision -- --worker karachi-foods --target local|staging|production --origin https://<the connector>
//   npm run provision -- --portal https://<the portal> --target ...
//   npm run provision -- --people karachi-foods --target ...
//   npm run provision -- --owner --target ...            Stockroom's own person, for the lessons that every company reads
//   npm run provision -- --reviewer --target ...         a reviewer of Stockroom, for the closed invoices in the sample
//   npm run provision -- --operator --target ...         an operator of Stockroom, who watches the service and may stop one company
// Secrets and first passwords go straight into git-ignored files. They are never printed.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { COMPANIES, type Company } from "../db/company-ids.ts";
import { type Person, peopleOf, personSql, portalClientSql, provisionSql, stockroomOperator, stockroomOwner, stockroomReviewer } from "./provision-sql.ts";

const STEP = join(import.meta.dirname, "../..");
export const FILES = { worker: "agent/.env.connector", portal: "portal/.dev.vars", people: "portal/.env.people" };
export const LOCAL_STATE = "../.local-state";

export interface Target {
  origin: string;
  d1: string;
  flags: string[];
}
export const localTarget: Target = { origin: "http://localhost:8787", d1: "10ca1000-0000-4000-8000-000000000023", flags: ["--local", "--persist-to", LOCAL_STATE] };

/** Runs the project's own cf CLI without a shell. Its output is shown only if it fails. */
export function cf(...args: string[]): string {
  const child = spawnSync(process.execPath, ["node_modules/cf/bin/cf", ...args], { encoding: "utf8", windowsHide: true });
  if (child.status !== 0) throw new Error(`cf ${args.slice(0, 3).join(" ")} failed:\n${child.stdout}\n${child.stderr}`);
  return child.stdout;
}
const run = (target: Target, statements: string[]) => cf("d1", "raw", target.d1, ...target.flags, "--batch", JSON.stringify(statements.map((sql) => ({ sql }))));

/** Sets values in a git-ignored file and leaves its other lines alone. */
export function setEnv(file: string, values: Record<string, string>): void {
  const path = join(STEP, file);
  const old = existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/) : [];
  const kept = old.filter((line) => line.trim() && !Object.keys(values).some((name) => line.startsWith(name + "=")));
  writeFileSync(path, [...kept, ...Object.entries(values).map(([name, value]) => `${name}=${value}`), ""].join("\n"));
}

/** The server writes its own resource row, which every new client points at, on its first request. */
async function ready(target: Target): Promise<string> {
  const ask = () => fetch(target.origin + "/.well-known/oauth-protected-resource/mcp");
  // While cf() runs, this process stands still and the server closes the idle connection. The first try can meet it.
  const answer = await ask().catch(ask);
  if (!answer.ok) throw new Error(`${target.origin} answered HTTP ${answer.status}. Start or deploy the connector first.`);
  return target.origin + "/mcp";
}

export async function provisionWorker(company: Company, target: Target): Promise<void> {
  const url = await ready(target);
  const { statements, identity } = await provisionSql(company, url);
  run(target, statements);
  const name = "AP_WORKER_" + company.replaceAll("-", "_").toUpperCase();
  setEnv(FILES.worker, { CONNECTOR_URL: url, [name + "_ID"]: identity.clientId, [name + "_SECRET"]: identity.clientSecret });
  console.log(`${company}: the worker signs in as ${identity.clientId}. Its secret is in ${FILES.worker}.`);
}

export async function provisionPortal(portalUrl: string, target: Target): Promise<void> {
  const { statements, identity } = await portalClientSql(portalUrl, await ready(target));
  run(target, statements);
  setEnv(FILES.portal, { CONNECTOR_CLIENT_ID: identity.clientId, CONNECTOR_CLIENT_SECRET: identity.clientSecret });
  console.log(`The portal is ${identity.clientId}. Its secret is in ${FILES.portal}.`);
}

export async function provisionPeople(company: Company, target: Target): Promise<void> {
  const people = peopleOf(company);
  run(target, (await Promise.all(people.map(personSql))).flat());
  for (const p of people) setEnv(FILES.people, { [p.email]: p.password });
  console.log(`${company}: ${people.map((p) => p.email).join(" and ")}. Their first passwords are in ${FILES.people}.`);
}

export async function provisionStockroom(person: Person, target: Target): Promise<void> {
  run(target, await personSql(person));
  setEnv(FILES.people, { [person.email]: person.password });
  console.log(`Stockroom: ${person.email}. The first password is in ${FILES.people}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const text = { type: "string" } as const;
  const { values } = parseArgs({ options: { worker: text, portal: text, people: text, owner: { type: "boolean", default: false }, reviewer: { type: "boolean", default: false }, operator: { type: "boolean", default: false }, target: text, origin: text } });
  const companyOf = (value: string) => {
    const company = COMPANIES.find((c) => c === value);
    if (!company) throw new Error("Name one company: " + COMPANIES.join(" or "));
    return company;
  };
  let target = localTarget;
  if (values.target !== "local") {
    if (values.target !== "staging" && values.target !== "production") throw new Error("Choose --target local, staging or production.");
    const d1 = process.env[values.target === "production" ? "PROD_D1_ID" : "STAGING_D1_ID"];
    if (!d1 || !values.origin?.startsWith("https://")) throw new Error("Set the target's D1 id in the environment and pass --origin https://<the connector>.");
    target = { origin: values.origin.replace(/\/$/, ""), d1, flags: ["--mode", values.target] };
  }
  if (values.worker) await provisionWorker(companyOf(values.worker), target);
  if (values.portal) await provisionPortal(new URL(values.portal).origin, target);
  if (values.people) await provisionPeople(companyOf(values.people), target);
  if (values.owner) await provisionStockroom(stockroomOwner(), target);
  if (values.reviewer) await provisionStockroom(stockroomReviewer(), target);
  if (values.operator) await provisionStockroom(stockroomOperator(), target);
}
