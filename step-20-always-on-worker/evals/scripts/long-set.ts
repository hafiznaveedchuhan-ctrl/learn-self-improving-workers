// The long golden set.
//   npm run sign-off:long              shows the 60 documents, 10 at a time, and asks a person to confirm them
//   npm run sign-off:long -- --write   writes the draft again after a change of the generator. It asks nothing
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { buildLongSet, LONG_FILE, LONG_README, longConfirmed, longHash, readLongSet } from "../src/long-set.ts";

if (process.argv.includes("--write")) {
  writeFileSync(LONG_FILE, `${JSON.stringify(buildLongSet(), null, 2)}\n`);
  console.log("Written: evals/long/karachi-foods.json. It is a draft until a person confirms it.");
} else {
  if (!process.stdin.isTTY) throw new Error("Only a person can confirm the set: run this in your own terminal.");
  const set = readLongSet();
  if (longConfirmed(set)) console.log("This set is confirmed already.");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let right = true;
  for (let i = 0; right && i < set.length; i += 10) {
    for (const d of set.slice(i, i + 10)) console.log(`\n${d.document}\n  ${d.facts.join("\n  ")}\n  ANSWER: ${d.expected.decision}${d.expected.code ? ` [${d.expected.code}]` : ""}${d.expected.amount === null ? "" : `, PKR ${d.expected.amount.toLocaleString("en-US")}`}`);
    right = (await terminal.question(`\nAre these answers right? (${Math.min(i + 10, set.length)} of ${set.length}) y/n `)).trim().toLowerCase() === "y";
  }
  terminal.close();
  if (right) {
    const text = readFileSync(LONG_README, "utf8").replace(/\nConfirmed by a person: .*\n/g, "\n").trimEnd();
    writeFileSync(LONG_README, `${text}\n\nConfirmed by a person: ${longHash(set)}, ${new Date().toISOString().slice(0, 10)}\n`);
  }
  console.log(right ? "\nConfirmed." : "\nNot confirmed. The answers come from connector/db/month-end.ts: correct them there, then run this with --write.");
}
