// Shows what would change in the live agent, environment and policies, and changes it only on a yes.
// For the host on this computer. A deployed host gets a change only through "npm run release" in evals/, which measures it first.
//   npm run apply            shows the plan, then asks
//   npm run apply -- --yes   for when there is no terminal to ask in, after you have read the plan
//   npm run apply -- --draft tries files that are not committed yet, on this computer's own host only
// It refuses instructions, models, limits and prices that are not the committed file, and instructions that the changelog does not know.
import { parseArgs } from "node:util";
import { applyChanges, describePlan, planChanges } from "../src/apply.ts";
import { apiOf, hostFrom, isLocal, readFiles, readLock, saysYes, whyNotReviewed, writeLock } from "./files.ts";

try {
  const { values } = parseArgs({ options: { yes: { type: "boolean", default: false }, draft: { type: "boolean", default: false } } });
  const host = hostFrom(process.env);
  if (!isLocal(host)) throw new Error('A deployed host serves customers. Use "npm run release" in evals/: it runs the evals first, and a canary company before all the others.');
  const files = readFiles();
  const refused = (await whyNotReviewed(files)).join("\n");
  if (refused && !values.draft) throw new Error(`Refused: ${refused}`);
  if (refused) console.log(`DRAFT, on this computer only. ${refused}\n`);
  const lock = readLock(host);
  const api = apiOf(host);
  const steps = await planChanges(files, lock, await api.list());
  console.log(`Plan for ${host.url}\n\n${describePlan(steps)}\n`);
  if (steps.every((s) => s.action === "unchanged")) console.log("Nothing to change.");
  else if (await saysYes("Apply this plan?", values.yes)) {
    const after = await applyChanges(steps, files, lock, api, (next) => writeLock(host, next));
    for (const [kind, { id, version }] of Object.entries(after.resources)) console.log(`${kind}: ${id}, version ${version}`);
  } else console.log("Nothing was changed.");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
