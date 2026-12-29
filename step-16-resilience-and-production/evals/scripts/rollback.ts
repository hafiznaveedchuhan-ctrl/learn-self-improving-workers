// One step back, at once. It asks nothing and measures nothing, because it is for a bad day.
//   npm run rollback     with a canary on: its companies run again what everybody runs. Without one: every company runs the last release again
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { rollBack } from "../../agent/src/release.ts";
import { apiOf, hostFrom, isLocal, readLock, readPrevious, writeLock, writePrevious } from "../../agent/scripts/files.ts";
import { EVALS } from "../src/cases.ts";

try {
  const host = hostFrom(process.env);
  const { lock, previous, did } = await rollBack(readLock(host), readPrevious(host), apiOf(host));
  writeLock(host, lock);
  writePrevious(host, previous);
  const now = Object.entries(lock.resources).map(([kind, r]) => `${kind} version ${r.version}`).join(", ") || "nothing";
  appendFileSync(join(EVALS, "..", isLocal(host) ? "release-log.local.md" : "release-log.md"), `- ${new Date().toISOString()} rollback, ${did}: ${now}\n`);
  console.log(`Done: ${did}. Every company runs ${now}. A session that has begun ends on the version it began with.\nThe files in agent/ still hold the new set. Take the change back in git too, or the next release brings it again.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
