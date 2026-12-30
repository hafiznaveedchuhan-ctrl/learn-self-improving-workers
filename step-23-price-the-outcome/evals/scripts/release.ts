// A release of the files in agent/: checked first, then one company, then all. RELEASE.md is the plan behind it.
//   npm run release -- --check                              every suite, the golden set and the injection set. It changes nothing on the host
//   npm run release -- --canary org_karachi_foods           checks, shows the changes, asks, and gives them to this company only
//   npm run release -- --drill                              every fault on purpose, at the canary's company, on this computer. Needs the four parts
//                                                           running here with FAULTS set: production can't have faults, so the same files are drilled here
//   npm run release -- --compare                            the canary beside the other companies, since it began
//   npm run release -- --all [--accept "why this is fine"]  after a week: gives them to every company
//   npm run rollback                                        one step back, at any moment
// --resume and --pause 20 go to the eval. --yes answers the question when there is no terminal, after you have read the plan.
// --rehearsal, for the host on this computer only: a stand-in answers the eval, the files may be uncommitted, and nobody waits a week.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { describePlan, planChanges } from "../../agent/src/apply.ts";
import { releaseToAll, startCanary } from "../../agent/src/release.ts";
import { apiOf, hostFrom, isLocal, readFiles, readLock, saysYes, whyNotReviewed, writeLock, writePrevious } from "../../agent/scripts/files.ts";
import { EVALS, goldenCases } from "../src/cases.ts";
import { FAULTS } from "../../shared/src/faults.ts";
import { compareCanary, comparisonTable, Costs, readDrill, readGate, stateOf, stillCounts, whyNoDrill, whyNotAll, writeDrill, writeGate } from "../src/release.ts";
import { confirmed } from "../src/signed.ts";

const { values } = parseArgs({
  options: {
    check: { type: "boolean", default: false },
    canary: { type: "string", multiple: true },
    compare: { type: "boolean", default: false },
    drill: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    accept: { type: "string" },
    rehearsal: { type: "boolean", default: false },
    resume: { type: "boolean", default: false },
    pause: { type: "string" },
    yes: { type: "boolean", default: false },
  },
});
const { rehearsal } = values;
const NOT_FOR_CHILDREN = /^(GROQ_API_KEY|ANTHROPIC_API_KEY|OPERATOR_KEY|VAULT_KEY|AGENT_HOST_URL)$/;
/** The suites and the local cost report get no key. They need none. */
const withoutKeys = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !NOT_FOR_CHILDREN.test(name)));

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv, show: boolean): Promise<{ code: number; out: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk: Buffer) => {
        out += chunk;
        if (show) process.stdout.write(chunk);
      });
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? 1, out }));
  });
}

/** Every suite, among them the cross-tenant ones, and then the eval against target.json. Throws below target. */
async function check(): Promise<void> {
  const state = stateOf();
  if (stillCounts(readGate(), state, rehearsal, new Date())) return console.log("These exact files passed the check in the last day.");
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Start this with "npm run release".');
  console.log("The suites of connector, actions, agent and portal, with every test that one company can't reach another...");
  const suites = await Promise.all(["connector", "actions", "agent", "portal"].map(async (part) => ({ part, ...(await run([npm, "test"], join(EVALS, "..", part), withoutKeys(), false)) })));
  for (const { part, code, out } of suites) console.log(`${part}: ${code === 0 ? "passed" : `FAILED\n${out.slice(-3000)}`}`);
  if (suites.some((s) => s.code !== 0)) throw new Error("Refused: a suite failed.");
  console.log("The golden set and the injection set...");
  const { code } = await run(["scripts/run.ts", ...(rehearsal ? ["--stand-in", "careful"] : []), ...(values.resume ? ["--resume"] : []), ...(values.pause ? ["--pause", values.pause] : [])], EVALS, process.env, true);
  if (code !== 0) throw new Error("Refused: the eval is below target.json, or did not finish.");
  if (stateOf() !== state) throw new Error("Refused: a file changed during the check. Start again.");
  writeGate({ state, stand_in: rehearsal, time: new Date().toISOString() });
  console.log("The check passed.");
}

async function costs(days: number, local: boolean) {
  const { code, out } = await run(["scripts/cost.ts", "--json", "--days", String(days)], join(EVALS, "../portal"), local ? withoutKeys() : process.env, false);
  if (code !== 0) throw new Error(`The cost report failed:\n${out.slice(-1000)}`);
  return Costs.parse(JSON.parse(out.slice(out.indexOf("{")))).companies;
}

try {
  if ([values.check, values.canary, values.drill, values.compare, values.all].filter(Boolean).length !== 1) throw new Error("Choose one: --check, --canary <company>, --drill, --compare or --all.");
  const host = hostFrom(process.env);
  if (rehearsal && !isLocal(host)) throw new Error("A rehearsal is for the host on this computer only.");
  const log = (line: string) => appendFileSync(join(EVALS, "..", isLocal(host) ? "release-log.local.md" : "release-log.md"), `- ${new Date().toISOString()} ${line}${rehearsal ? " (rehearsal)" : ""}\n`);
  const api = apiOf(host);

  if (values.check || values.canary) {
    const files = readFiles();
    const refused = await whyNotReviewed(files);
    if (refused.length > 0 && !rehearsal) throw new Error(`Refused:\n${refused.join("\n")}`);
    const cases = goldenCases();
    if (!rehearsal && confirmed(cases).length < cases.length) throw new Error(`Refused: a person has confirmed ${confirmed(cases).length} of ${cases.length} golden cases, so the gate itself is not proven. Use "npm run sign-off".`);
    if (values.canary) {
      const known = (await costs(1, isLocal(host))).map((c) => c.org_id);
      const unknown = values.canary.filter((c) => !known.includes(c));
      if (unknown.length > 0) throw new Error(`Refused: no such company: ${unknown.join(", ")}. A canary that nobody runs shows nothing. The companies are ${known.join(", ")}.`);
    }
    await check();
    if (values.canary) {
      const lock = readLock(host);
      console.log(`\nFor ${values.canary.join(", ")} only, on ${host.url}:\n\n${describePlan(await planChanges(files, lock, await api.list()))}\n`);
      if (await saysYes("Start this canary?", values.yes)) {
        const next = await startCanary(files, values.canary, lock, api);
        writeLock(host, next);
        log(`canary at ${values.canary.join(", ")}: ${versions(next.canary!.resources)}`);
        console.log(`The canary runs ${versions(next.canary!.resources)}. Everybody else runs what they ran. "npm run rollback" ends it.`);
      } else console.log("Nothing was changed.");
    }
  } else {
    const lock = readLock(host);
    if (!lock.canary) throw new Error("Refused: no canary is on.");
    if (values.drill) {
      const [company] = lock.canary.org_ids as [string];
      const state = stateOf();
      const { code } = await run(["scripts/fault-drill.ts", "--company", company.replace(/^org_/, "").replaceAll("_", "-")], join(EVALS, "../actions"), withoutKeys(), true);
      if (code !== 0) throw new Error('Refused: the fault drill failed. RUNBOOK.md says what each fault should look like. "npm run rollback" ends the canary.');
      if (stateOf() !== state) throw new Error("Refused: a file changed during the drill. Start again.");
      writeDrill({ state, company, faults: [...FAULTS], time: new Date().toISOString() });
      log(`the fault drill passed at ${company}, on this computer`);
    } else {
      const [since, now] = [new Date(lock.canary.since), new Date()];
      const comparison = compareCanary(await costs(Math.max((now.getTime() - since.getTime()) / 86_400_000, 0.0001), isLocal(host)), lock.canary.org_ids);
      console.log(comparisonTable(comparison));
      if (values.all) {
        const why = [...whyNoDrill(readDrill(), stateOf(), lock.canary.org_ids), ...whyNotAll(comparison, since, now, values.accept, rehearsal)];
        if (why.length > 0) throw new Error(`\nRefused:\n${why.map((w) => `- ${w}`).join("\n")}\nWhat is only worse can be accepted with --accept "your reason".`);
        if (await saysYes(`\nGive ${versions(lock.canary.resources)} to every company?`, values.yes)) {
          const done = await releaseToAll(lock, api);
          // The way back is saved first.
          writePrevious(host, done.previous);
          writeLock(host, done.lock);
          log(`all companies: ${versions(done.lock.resources)}${comparison.worse.length > 0 ? `. Accepted: ${comparison.worse.join("; ")}. Because: ${values.accept}` : ""}`);
          console.log(`Every company runs ${versions(done.lock.resources)}. "npm run rollback" brings the last release back.`);
        } else console.log("Nothing was changed.");
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

function versions(resources: Record<string, { version: number } | undefined>): string {
  return Object.entries(resources).map(([kind, r]) => `${kind} version ${r?.version}`).join(", ");
}
