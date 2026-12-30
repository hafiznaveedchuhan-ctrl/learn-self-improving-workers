// Loads the policies of one company from onboarding/<company>.json into the action layer.
//   npm run policies -- multan-wholesale              on this computer
//   npm run policies -- multan-wholesale --change     after the file has changed: the rules in the database become the file's
// For a deployed database set ACTIONS_OWNER_URL (the migration owner's) in the shell. Safe to run again.
import { parseArgs } from "node:util";
import { Client } from "pg";
import { readCompanyFile } from "../../scripts/company-file.ts";
import { applyPolicies } from "./company-policies.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { change: { type: "boolean", default: false } } });
const file = readCompanyFile(positionals[0]);
const db = new Client({ connectionString: process.env.ACTIONS_OWNER_URL ?? "postgres://local:none@127.0.0.1:45433/postgres" });
await db.connect();
try {
  await db.query("BEGIN");
  const { written, differences } = await applyPolicies(async <T extends Record<string, unknown>>(sql: string, given?: unknown[]) => (await db.query<T>(sql, given)).rows, "org_" + file.company.replaceAll("-", "_"), file.policies, values.change);
  await db.query("COMMIT");
  if (written > 0) console.log(`${file.company}: ${written} policies from its file.`);
  else if (differences.length === 0) console.log(`${file.company}: its policies are the ones of its file already.`);
  else {
    console.error(`${file.company} has other policies than its file, so nothing was changed:\n- ${differences.join("\n- ")}\nRead both, and then run it again with --change.`);
    process.exitCode = 1;
  }
} catch (error) {
  await db.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await db.end();
}
