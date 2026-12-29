// Shows me the sample invoice files one by one, and writes down which answers I confirm. It asks a person, so it needs a terminal.
//   npm run sign-off:files               every file that is not confirmed yet
//   npm run sign-off:files -- f05        one file
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { ANSWERS_FILE, FILES, readAnswers } from "../src/file-set.ts";

if (!process.stdin.isTTY) throw new Error("Only a person can confirm an answer: run this in your own terminal.");
const answers = readAnswers();
const wanted = process.argv.slice(2);
const open = answers.filter((a) => (wanted.length > 0 ? wanted.includes(a.id) : !a.confirmed_by));
const terminal = createInterface({ input: process.stdin, output: process.stdout });
console.log(`${answers.filter((a) => a.confirmed_by).length} of ${answers.length} files are confirmed. Open each file and compare it with the answers. y = all are right, n = one is wrong, q = stop.`);
for (const [i, a] of open.entries()) {
  console.log(`\n--- ${i + 1} of ${open.length}: ${a.id} (${a.company}) ${a.about}\nOpen: ${join(FILES, a.file)}`);
  const { lines, ...head } = a.right;
  for (const [name, value] of Object.entries(head)) console.log(`  ${name}: ${value ?? "NOTHING, a person must decide"}`);
  for (const [sku, quantity, price] of lines) console.log(`  line: ${sku}, ${quantity ?? "NO QUANTITY, a person must decide"} at ${price}`);
  let said = "";
  while (!["y", "n", "q"].includes(said)) said = (await terminal.question("Does the document say exactly this? (y/n/q) ")).trim().toLowerCase();
  if (said === "q") break;
  a.confirmed_by = said === "y" ? `me, ${new Date().toISOString().slice(0, 10)}` : "";
  writeFileSync(ANSWERS_FILE, `${JSON.stringify(answers, null, 2)}\n`);
  if (said === "n") console.log(`Correct it in src/file-set.ts, run "npm run make-files", and then "npm run sign-off:files -- ${a.id}".`);
}
terminal.close();
console.log(`\n${readAnswers().filter((a) => a.confirmed_by).length} of ${answers.length} files are confirmed.`);
