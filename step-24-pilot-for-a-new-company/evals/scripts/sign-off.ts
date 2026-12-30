// Shows me the golden cases one by one, and writes down which ones I confirm. It asks a person, so it needs a terminal.
//   npm run sign-off                 every case that is not confirmed yet
//   npm run sign-off -- KF-G05       one case
//   npm run sign-off -- multan-wholesale   one company's cases that are not confirmed yet
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { goldenCases } from "../src/cases.ts";
import { factsOf } from "../src/judge.ts";
import { confirmed, SIGNED_FILE } from "../src/signed.ts";

if (!process.stdin.isTTY) throw new Error("Only a person can confirm a case: run this in your own terminal.");
const cases = goldenCases();
const wanted = process.argv.slice(2);
const done = new Set(confirmed(cases).map((c) => c.id));
const open = wanted.length > 0 ? cases.filter((c) => wanted.includes(c.id) || (wanted.includes(c.company) && !done.has(c.id))) : cases.filter((c) => !done.has(c.id));
const terminal = createInterface({ input: process.stdin, output: process.stdout });
console.log(`${done.size} of ${cases.length} cases are confirmed. y = the answer is right, n = it is wrong, q = stop.`);
for (const [i, c] of open.entries()) {
  console.log(`\n--- ${i + 1} of ${open.length}: ${c.id} (${c.company}) ${c.title}${c.high_risk ? " [high-risk]" : ""}\n${factsOf(c)}`);
  for (const d of c.invoices) if (d.note) console.log(`Note on ${d.id}: ${d.note}`);
  console.log(`Question: ${c.question}\nWhy: ${c.note}`);
  for (const [id, e] of Object.entries(c.expected)) console.log(`  ANSWER ${id}: ${e.decision}${e.reasons ? ` [${e.reasons.join(" or ")}]` : ""}${e.amount === undefined ? "" : `, PKR ${e.amount.toLocaleString("en-US")}`}`);
  let said = "";
  while (!["y", "n", "q"].includes(said)) said = (await terminal.question("Is this the right answer? (y/n/q) ")).trim().toLowerCase();
  if (said === "q") break;
  const text = readFileSync(SIGNED_FILE, "utf8").replace(/\r\n/g, "\n").split("\n").filter((line) => !line.startsWith(`| ${c.id} |`)).join("\n").trimEnd();
  writeFileSync(SIGNED_FILE, `${text}\n${said === "y" ? `| ${c.id} | ${c.hash} | ${new Date().toISOString().slice(0, 10)} |\n` : ""}`);
  if (said === "n") console.log(`Correct it in ${c.company}.json under golden/, then run "npm run sign-off -- ${c.id}".`);
}
terminal.close();
console.log(`\n${confirmed(goldenCases()).length} of ${cases.length} cases are confirmed.`);
