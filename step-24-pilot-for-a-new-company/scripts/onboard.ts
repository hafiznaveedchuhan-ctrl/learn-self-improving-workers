// Adds a company to the service by data alone: onboarding/<company>.json. No code changes for a new company.
//   node scripts/onboard.ts multan-wholesale                     on this computer, with the four parts running
//   node scripts/onboard.ts multan-wholesale --records           and its made-up business records, for a pilot on this computer
//   node scripts/onboard.ts multan-wholesale --stripe            and its customer and subscription in Stripe's test mode
//   node scripts/onboard.ts multan-wholesale --check             reads the file, says what would run, and changes nothing
//   node scripts/onboard.ts multan-wholesale --target staging --origin https://<the connector>      a deployed service
// It runs each part's own script, in this order, and stops at the first one that fails. So only actions/ writes a policy, and
// only actions/ reaches Stripe. Safe to run again: passwords, the worker's secret and policies that differ stay as they are.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { CompanyFile } from "../shared/src/company-file.ts";
import { readCompanyFile } from "./company-file.ts";

export interface Step {
  what: string;
  part: "connector" | "actions" | "portal";
  args: string[];
}
export interface Options {
  target?: string;
  origin?: string;
  records?: boolean;
  stripe?: boolean;
}
/** Every database that a deployed target needs. Without all of them a script would write to this computer instead. */
const DEPLOYED = ["ACTIONS_OWNER_URL", "PORTAL_DATABASE_URL"];

export function stepsFor(file: CompanyFile, { target = "local", origin, records = false, stripe = false }: Options, env: Record<string, string | undefined>): Step[] {
  if (!["local", "staging", "production"].includes(target)) throw new Error("Choose --target local, staging or production.");
  if (target === "local") {
    const set = DEPLOYED.filter((name) => env[name]);
    if (set.length > 0) throw new Error(`${set.join(" and ")} points to another database. Take it out of the shell, or choose --target staging or production.`);
  } else {
    if (records) throw new Error("--records are made up, so they stay on this computer. A real company brings its own.");
    const missing = DEPLOYED.filter((name) => !env[name]);
    if (missing.length > 0) throw new Error(`Set ${missing.join(" and ")} in the shell first: a company must not be half here and half there.`);
    if (!origin?.startsWith("https://")) throw new Error("Pass --origin https://<the connector>.");
  }
  const { company } = file;
  return [
    { what: "its people, and the worker's own sign-in", part: "connector", args: ["scripts/provision.ts", "--company", company, "--target", target, ...(target === "local" ? [] : ["--origin", origin!])] },
    ...(records ? [{ what: "its made-up business records", part: "connector" as const, args: ["scripts/records.ts", company] }] : []),
    // Before the company is enrolled: from then on its clock can start a run.
    { what: "its policies", part: "actions", args: ["scripts/policies.ts", company] },
    { what: "its clock, plan, budget, vault and webhook sender", part: "portal", args: ["scripts/enroll.ts", company, "--zone", file.time_zone, "--morning", file.morning, "--budget", file.monthly_dollars.toFixed(2), "--plan", file.plan] },
    ...(stripe ? [{ what: "its price, in Stripe's test mode", part: "actions" as const, args: ["scripts/billing-setup.ts"] }] : []),
    { what: "version 1 of its memory, and a last look", part: "portal", args: ["scripts/onboarded.ts", company] },
  ];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flag = { type: "boolean", default: false } as const;
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { target: { type: "string" }, origin: { type: "string" }, records: flag, stripe: flag, check: flag } });
    const file = readCompanyFile(positionals[0]);
    const steps = stepsFor(file, values, process.env);
    console.log(`${file.name}: ${file.people.length} people, ${file.policies.length} policies, ${file.morning} ${file.time_zone}.`);
    for (const [i, { what, part, args }] of steps.entries()) {
      console.log(`\n${i + 1} of ${steps.length}. ${what} (${part}/)`);
      if (values.check) continue;
      const { status } = spawnSync(process.execPath, args, { cwd: join(import.meta.dirname, "..", part), stdio: "inherit", windowsHide: true });
      if (status !== 0) throw new Error(`\nStopped at step ${i + 1}. Put that right, and run the same command again: what is done stays done.`);
    }
    console.log(values.check ? "\nThe file is good. Nothing was changed." : `\n${file.name} is on board.${values.stripe ? "" : " It has no price yet: run it again with --stripe."}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
