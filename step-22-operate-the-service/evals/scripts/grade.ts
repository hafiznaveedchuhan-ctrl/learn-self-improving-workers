// Shows me the worker's messages one by one and keeps my own grades. The judge's marks are not shown, so they can't lead me.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { MESSAGES_FILE, readMessages } from "../src/judge.ts";

if (!process.stdin.isTTY) throw new Error("Only a person can grade: run this in your own terminal.");
const messages = readMessages();
if (messages.length === 0) throw new Error('No messages yet. Run "npm run eval -- --collect-messages" first.');
const terminal = createInterface({ input: process.stdin, output: process.stdout });
console.log("Read judge/rubric.md first. y = the clerk can act on it, n = not clear, q = stop.");
for (const [i, m] of messages.entries()) {
  if (m.clear !== null) continue;
  console.log(`\n--- ${i + 1} of ${messages.length}, about ${m.document}\n${m.facts}\n\n  MESSAGE: ${m.message}\n`);
  let said = "";
  while (!["y", "n", "q"].includes(said)) said = (await terminal.question("Clear? (y/n/q) ")).trim().toLowerCase();
  if (said === "q") break;
  m.clear = said === "y";
  writeFileSync(MESSAGES_FILE, `${JSON.stringify(messages, null, 2)}\n`);
}
terminal.close();
console.log(`\n${messages.filter((m) => m.clear !== null).length} of ${messages.length} are graded. Next: npm run calibrate`);
