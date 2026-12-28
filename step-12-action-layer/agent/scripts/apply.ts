// Shows what would change in the live agent, environment and policies, and changes it only on a yes.
//   npm run apply            shows the plan, then asks
//   npm run apply -- --yes   for when there is no terminal to ask in, after you have read the plan
//   npm run apply -- --draft tries instructions that are not committed yet, on this computer's own host only
// It refuses instructions that are not the committed file, or that the changelog does not know.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { applyChanges, describePlan, planChanges } from "../src/apply.ts";
import { whyNotLive } from "../src/instructions.ts";
import { apiOf, committedInstructions, hostFrom, PROMPTS, readFiles, readLock, readPrompt, writeLock } from "./files.ts";

try {
  const { values } = parseArgs({ options: { yes: { type: "boolean", default: false }, draft: { type: "boolean", default: false } } });
  const host = hostFrom(process.env);
  const files = readFiles();
  if (!host.url.includes("//localhost") && files.agent.mcp_server.url.includes("//localhost")) throw new Error("agent.yaml still names the connector on this computer. Put the deployed connector in agent.yaml and environment.yaml first.");
  const checks = Object.entries(PROMPTS).map(([field, { file, changelog }]) => whyNotLive(files.agent[field as keyof typeof PROMPTS], committedInstructions("HEAD", file), readPrompt(changelog), file, changelog));
  const refused = (await Promise.all(checks)).filter((why) => why !== undefined).join("\n");
  if (refused && !(values.draft && new URL(host.url).hostname === "localhost")) throw new Error(`Refused: ${refused}`);
  if (refused) console.log(`DRAFT, on this computer only. ${refused}\n`);
  const lock = readLock(host);
  const api = apiOf(host);
  const steps = await planChanges(files, lock, await api.list());
  console.log(`Plan for ${host.url}\n\n${describePlan(steps)}\n`);
  if (steps.every((s) => s.action === "unchanged")) console.log("Nothing to change.");
  else if (await confirmed(values.yes)) {
    const after = await applyChanges(steps, files, lock, api, (next) => writeLock(host, next));
    for (const [kind, { id, version }] of Object.entries(after.resources)) console.log(`${kind}: ${id}, version ${version}`);
  } else console.log("Nothing was changed.");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

async function confirmed(yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const said = await terminal.question('Apply this plan? Type "yes": ');
  terminal.close();
  return said.trim() === "yes";
}
