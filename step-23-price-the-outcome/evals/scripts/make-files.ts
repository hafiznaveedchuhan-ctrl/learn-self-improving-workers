// Writes the 20 sample invoice files to evals/files/, and the right answer for each field to answers.json.
//   npm run make-files
// The same samples always give the same bytes. A file that I have confirmed keeps its confirmation only while it and its answers stay the same.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWERS_FILE, bytesOf, FILES, readAnswers, SAMPLES, sha256Of, type FileAnswer } from "../src/file-set.ts";

mkdirSync(FILES, { recursive: true });
const before = readAnswers();
const answers = SAMPLES.map((sample): FileAnswer => {
  const { name, bytes } = bytesOf(sample);
  writeFileSync(join(FILES, name), bytes);
  const made = { id: sample.id, company: sample.company, file: name, sha256: sha256Of(bytes), about: sample.about, right: sample.right };
  const old = before.find((a) => a.id === sample.id);
  const same = old && old.sha256 === made.sha256 && JSON.stringify(old.right) === JSON.stringify(made.right);
  return { ...made, confirmed_by: same ? old.confirmed_by : "" };
});
writeFileSync(ANSWERS_FILE, `${JSON.stringify(answers, null, 2)}\n`);
console.log(`${answers.length} files. ${answers.filter((a) => a.confirmed_by).length} have answers that a person has confirmed.`);
