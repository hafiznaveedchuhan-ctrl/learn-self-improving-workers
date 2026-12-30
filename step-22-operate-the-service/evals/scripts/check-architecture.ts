// The holdout set stays closed: only one file opens it, and nothing that makes the worker's prompts, tools or memory names it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVALS } from "../src/cases.ts";

const STEP = join(EVALS, "..");
const SKIP = /(^|[\\/])(node_modules|\.cloudflare|dist|\.local-state|results|traces)([\\/]|$)/;
/** The path is in src/holdout.ts alone. The others only call it, print its score or say what the score means. */
const MAY_NAME = new Set(["evals/src/holdout.ts", "evals/src/summary.ts", "evals/src/report.ts", "evals/scripts/run.ts", "evals/scripts/check-architecture.ts", "shared/src/regression.ts", "evals/src/regression.ts"]);
const problems: string[] = [];
for (const file of readdirSync(STEP, { recursive: true, encoding: "utf8" }).map((f) => f.replaceAll("\\", "/"))) {
  if (SKIP.test(file) || !/\.(ts|js|mjs|yaml|json)$/.test(file) || file.startsWith("evals/test/") || file.startsWith("evals/holdout/")) continue;
  const source = readFileSync(join(STEP, file), "utf8");
  if (/holdout/i.test(source) && !MAY_NAME.has(file) && file !== "evals/target.json") problems.push(`${file} names the holdout set`);
  if (file !== "evals/src/holdout.ts" && file !== "evals/scripts/check-architecture.ts" && /["'`/]holdout["'`/]/.test(source) && file !== "evals/target.json") problems.push(`${file} opens the holdout folder`);
  if (!file.startsWith("evals/") && /\/evals\//.test(source)) problems.push(`${file} reads the evals: the worker must not see them`);
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("Architecture checks passed");
