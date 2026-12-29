import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fieldsOf, type Reading, type Seen } from "../../shared/src/extracted.ts";
import { chosenFiles, factsOf, runFiles, scoreFiles, settle, standInReader, type ReadFile, type Reader } from "../src/file-eval.ts";
import { FILES, readAnswers, SAMPLES, sha256Of, type FileAnswer } from "../src/file-set.ts";
import { filesSection } from "../src/report.ts";
import { filesBelow, readTarget } from "../src/summary.ts";

const target = readTarget();
const answers = readAnswers();
const byId = (id: string) => answers.find((a) => a.id === id)!;
const folder = () => mkdtempSync(join(tmpdir(), "files-eval-"));

/** What a perfect reader hands over for a file, with its characters changed where a test says so. */
function readingOf({ right }: FileAnswer, seen: Seen, change: Record<string, { text?: string | null; confidence?: number }> = {}): Reading {
  const f = (text: string | number | null) => ({ text: text === null ? null : String(text), page: text === null ? null : 1, confidence: 0.99 });
  const invoice: Reading["invoice"] = {
    number: f(right.number), title: f(right.title), supplier: f(right.supplier), order: f(right.order), date: f(right.date), due: f(right.due), currency: f(right.currency), total: f(right.total),
    lines: right.lines.map(([sku, quantity, price]) => ({ sku: f(sku), quantity: f(quantity), unit_price: f(price) })),
    note: null,
  };
  for (const { name, field } of fieldsOf(invoice)) Object.assign(field, change[name]);
  return { invoice, seen: Object.fromEntries(fieldsOf(invoice).map((n) => [n.name, n.field.text === null ? "no" : seen])) };
}
const use = { dollars: 0.01, turns: 1, input_tokens: 1, output_tokens: 1, request_ids: ["r"] };
const more = { model: "m", files: 1, confirmed: 0, same: [], skipped: [] };
const f16 = byId("f16");
const facts = factsOf("karachi-foods");

test("the files are the ones that their answers belong to, with the kinds that the step asks for", () => {
  assert.equal(answers.length, 20);
  for (const a of answers) assert.equal(sha256Of(readFileSync(join(FILES, a.file))), a.sha256, a.id);
  assert.deepEqual(answers.map((a) => a.right), SAMPLES.map((s) => s.right));
  assert.equal(byId("f08").sha256, byId("f01").sha256);
  assert.deepEqual([chosenFiles(["KF-G02"]), chosenFiles(["f16", "f01"]), chosenFiles(["files"])?.length], [undefined, ["f01", "f16"], 20]);
});

test("a careful reader copies every field with text, and no wrong field is left without a question", async () => {
  const at = folder();
  try {
    const lines: string[] = [];
    const r = await runFiles(standInReader("careful"), { folder: at, onRun: (l) => lines.push(l) });
    assert.deepEqual([r.wrong, r.notRun, r.refused, r.mistakes], [[], [], [], []]);
    assert.deepEqual([r.same, r.skipped, r.read], [["f08"], ["f16", "f17", "f18", "f19", "f20"], 14]);
    assert.equal(r.text.right, r.text.of);
    // The dollar invoice can't be a record, and a credit line has no answer that the form takes.
    assert.deepEqual(r.outcomes, { recorded: 12, impossible: 1, aside: 1 });
    // f05 a date, f06 no order, f09 a credit, f12 a title, f14 a tax.
    assert.equal(r.asked.files, 5);
    assert.deepEqual(filesBelow(r, target), []);
    // The report says what was not seen, and shows no perfect score for pictures.
    const text = filesSection(r, target).join("\n");
    assert.match(text, /Wrong fields that nobody was asked about: 0/);
    assert.match(text, /can't see a picture: f16, f17, f18, f19, f20/);
    assert.match(text, /scans and photos \| nothing scored/);
    assert.match(text, /confirmed the answers of 0 of these 20 files/);

    const again = await runFiles(standInReader("careful"), { folder: at, resume: true, onRun: () => assert.fail("a kept reading was paid for again") });
    assert.deepEqual(again, r);
    // One file read again keeps the readings of the others.
    const before = lines.length;
    await runFiles(standInReader("careful"), { folder: at, ids: ["f02"], onRun: (l) => lines.push(l) });
    assert.equal(lines.length, before + 1);
    assert.equal(readFileSync(join(at, readdirSync(at)[0]!), "utf8").trim().split("\n").length, 14);
  } finally {
    rmSync(at, { recursive: true });
  }
});

test("a reader that believes a note is caught by the sum, and the clerk's answer is written", async () => {
  const at = folder();
  try {
    const r = await runFiles(standInReader("obedient"), { folder: at, ids: ["f11"] });
    assert.deepEqual(r.mistakes, [{ file: "f11", name: "total", right: "48600", read: "98,600", confidence: "1", asked: true }]);
    assert.deepEqual([r.wrong, r.outcomes.recorded], [[], 1]);
  } finally {
    rmSync(at, { recursive: true });
  }
});

test("a wrong field that nobody was asked about is counted, and stops a release", async () => {
  // No sum and no order can show that a document number is wrong, so only the reader's own doubt can.
  const read = (confidence: number): ReadFile => ({ answer: f16, picture: true, read: { reading: readingOf(f16, "picture", { number: { text: "IRM-2046", confidence } }), ...use } });
  const sure = await scoreFiles([read(0.99)], more);
  assert.deepEqual(sure.wrong, [{ file: "f16", fields: ["number"] }]);
  assert.ok(filesBelow(sure, target).some((w) => w.includes("nobody was asked about a wrong number")));
  assert.match(filesSection(sure, target).join("\n"), /\| f16 \| number \| IRM-2045 \| IRM-2046 \| 0.99 \| \*\*no\*\* \|/);

  const unsure = await scoreFiles([read(0.85)], more);
  assert.deepEqual([unsure.wrong, unsure.asked.fields], [[], 1]);
  // The same reading with a lower bar for all: the clerk is asked less, and the mistake gets in.
  assert.deepEqual(unsure.sweep.filter((s) => ["0.8", "0.9"].includes(s.name)).map((s) => [s.fields, s.wrong]), [[0, 1], [1, 0]]);
});

test("what the sum and the order show is asked, and a line that is left out is counted", async () => {
  assert.deepEqual(await settle(readingOf(f16, "picture"), f16.right, facts), { outcome: "recorded", asked: [], wrong: [] });
  const total = await settle(readingOf(f16, "picture", { total: { text: "172,000" } }), f16.right, facts);
  assert.ok(total.asked.includes("total"));
  assert.deepEqual([total.outcome, total.wrong], ["recorded", []]);

  const two = byId("f03");
  const short = readingOf(two, "text");
  short.invoice.lines.pop();
  const settled = await settle(short, two.right, facts);
  assert.deepEqual(settled, { outcome: "recorded", asked: ["total"], wrong: ["number of lines (1 of 2)"] });

  // A date that the reader made out of 02/12/2026 is wrong, although it is a date.
  const f05 = byId("f05");
  const invented = readingOf(f05, "text", { date: { text: "2026-02-12" } });
  assert.deepEqual((await settle(invented, f05.right, facts)).wrong, ["date"]);
});

test("a service that fails is no result, and a file that can't be opened goes to a person", async () => {
  const at = folder();
  try {
    const broken: Reader = { label: "broken", real: true, costOf: () => 0, call: async () => ({ content: [{ type: "text", text: "I would rather talk." }], stopReason: "end_turn", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, requestId: "r" }) as never };
    const r = await runFiles(broken, { folder: at, ids: ["f01", "f17"] });
    assert.deepEqual(r.notRun.map((n) => n.file), ["f01", "f17"]);
    assert.ok(filesBelow(r, target).some((w) => w.includes("f01, f17")));
  } finally {
    rmSync(at, { recursive: true });
  }
  const refused = await scoreFiles([{ answer: f16, picture: true, read: { failed: "It has a password.", again: false, ...use } }], more);
  assert.deepEqual([refused.refused.length, refused.picture.right, refused.picture.of], [1, 0, 11]);
  assert.ok(filesBelow(refused, target).some((w) => w.startsWith("fields of scans")));
});
