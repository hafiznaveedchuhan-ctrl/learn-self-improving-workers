// The eval of the reader: every sample file goes through the host's own reader and the rule that decides when a person is
// asked. A clerk who is always right answers what is asked. What counts most is a wrong field that nobody was asked about.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { standInModel, type StandIn } from "../../agent/scripts/stand-in.ts";
import { standInFor, keyFor } from "./models.ts";
import { readerSystem } from "../../agent/src/instructions.ts";
import { nameOf, readyModel, type ReadyModel } from "../../agent/src/models.ts";
import { readFile, type FileRead } from "../../agent/src/reader.ts";
import { type Company } from "../../connector/db/company-ids.ts";
import { readCompany } from "../../connector/db/seed-ap.ts";
import { fieldsOf, judge, NO_ORDER, READ, Reading, SURE_ENOUGH, type Answers, type Facts, type Kind } from "../../shared/src/extracted.ts";
import { EVALS } from "./cases.ts";
import { FILES, readAnswers, SAMPLES, sha256Of, type FileAnswer } from "./file-set.ts";
import type { Rate } from "./summary.ts";
import { agent, policies } from "./worker.ts";

// Workers have this method, and so has a newer Node. The reader uses it for pictures.
const Bytes = Uint8Array.prototype as Uint8Array & { toBase64?: () => string };
Bytes.toBase64 ??= function (this: Uint8Array) {
  return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString("base64");
};

export interface Reader extends ReadyModel {
  label: string;
  real: boolean;
}
export function readerFor(env: Record<string, string | undefined>): Reader {
  const { reader } = agent.models;
  return { ...readyModel(reader, keyFor(reader, env)), label: nameOf(reader), real: true };
}
export const standInReader = (name: string): Reader => ({ label: standInFor(name).label, real: false, call: standInModel(name as StandIn), costOf: () => 0 });

/** The files of --only: undefined when it names none, and all of them for the word "files". */
export function chosenFiles(only: string[]): string[] | undefined {
  const ids = SAMPLES.map((s) => s.id);
  const chosen = only.includes("files") ? ids : ids.filter((id) => only.includes(id));
  return chosen.length > 0 ? chosen : undefined;
}

type Right = FileAnswer["right"];
type Value = string | number | null;
/** The right value of a field, in the form that code gives it. Null: a person has to decide. Undefined: the document has no such line. */
export function rightOf(right: Right, name: string): Value | undefined {
  const [head, at, part] = name.split(".") as [string, string?, string?];
  if (head !== "lines") return head === "total" ? right.total * 100 : (right[head as Exclude<keyof Right, "lines" | "total">] ?? null);
  const line = right.lines[Number(at)];
  return line && (part === "sku" ? line[0] : part === "quantity" ? line[1] : Math.round(line[2] * 100));
}
const equal = (a: Value | undefined, b: Value | undefined) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b);
const namesOf = ({ lines }: Right) => ["number", "title", "supplier", "order", "date", "due", "currency", "total", ...lines.flatMap((_, i) => [`lines.${i}.sku`, `lines.${i}.quantity`, `lines.${i}.unit_price`])];

/** What a clerk types who looks at the paper. Undefined when no answer in the form would be true, so the file is put aside. */
function typedBy(right: Right, name: string): string | undefined {
  const value = rightOf(right, name);
  if (name === "order") return right.order ?? NO_ORDER;
  if (typeof value === "number") return String(name === "total" || name.endsWith("unit_price") ? value / 100 : value);
  // A title that is a message, or a date with two readings: the clerk decides, and any readable answer does here.
  if (value === null) return name === "title" ? "Invoice" : name === "date" || name === "due" ? "2026-12-31" : undefined;
  return value;
}

export interface Settled {
  outcome: "recorded" | "impossible" | "aside";
  asked: string[];
  /** Wrong in the record, and nobody was asked. Empty when nothing was written. */
  wrong: string[];
}
/** One reading on its way to a record, with the real rule and a clerk who is always right. */
export async function settle(reading: Reading, right: Right, facts: Facts, sure: Record<Kind, number> = SURE_ENOUGH): Promise<Settled> {
  const answers: Answers = {};
  for (;;) {
    const judged = await judge(reading, answers, facts, sure);
    const asked = Object.keys(answers);
    if ("impossible" in judged) return { outcome: "impossible", asked, wrong: [] };
    if ("record" in judged) {
      const wrong = fieldsOf(reading.invoice).filter(({ name, kind, field }) => !answers[name] && !equal(field.text === null ? null : READ[kind](field.text), rightOf(right, name))).map((f) => f.name);
      // Nobody is asked about a line that the reader left out.
      if (judged.record.lines.length < right.lines.length) wrong.push(`number of lines (${judged.record.lines.length} of ${right.lines.length})`);
      return { outcome: "recorded", asked, wrong };
    }
    for (const { name } of judged.open) {
      const value = typedBy(right, name);
      if (value === undefined || answers[name]) return { outcome: "aside", asked: [...new Set([...asked, ...judged.open.map((o) => o.name)])], wrong: [] };
      answers[name] = { value, by: "the clerk" };
    }
  }
}

/** The company's own records, as the action layer reads them. */
export function factsOf(company: Company): Facts {
  const data = readCompany(company);
  const nameOfSupplier = (id: string) => data.suppliers.find((s) => s.id === id)!.name;
  return {
    suppliers: data.suppliers.map((s) => s.name),
    async order(id) {
      const order = data.purchase_orders.find((o) => o.id === id);
      return order && { supplier: nameOfSupplier(order.supplier_id), lines: order.lines.map((l) => ({ sku: l.sku, units: l.quantity, price_paisa: Math.round(l.unit_price * 100) })) };
    },
  };
}

export interface FilesResult {
  model: string;
  files: number;
  read: number;
  confirmed: number;
  same: string[];
  skipped: string[];
  /** The model's service failed or a limit was reached, so this says nothing about the reader. */
  notRun: { file: string; why: string }[];
  /** The file itself could not be read. It goes to a person, and its fields count as not copied. */
  refused: { file: string; why: string }[];
  text: Rate;
  picture: Rate;
  asked: { files: number; fields: number; of: number };
  outcomes: Record<Settled["outcome"], number>;
  wrong: { file: string; fields: string[] }[];
  mistakes: { file: string; name: string; right: string; read: string; confidence: string; asked: boolean }[];
  sweep: { name: string; fields: number; files: number; wrong: number }[];
  dollars: number;
}
const SWEEP = [0, 0.5, 0.8, 0.9, 0.95, 0.99];
const everyKind = (bar: number) => Object.fromEntries(Object.keys(SURE_ENOUGH).map((kind) => [kind, bar])) as Record<Kind, number>;
const plain = (text: string) => text.replace(/[\s|]+/g, " ").slice(0, 60);

export interface ReadFile {
  answer: FileAnswer;
  picture: boolean;
  read: FileRead;
}
/** From the readings to the numbers. It asks no model, so another threshold costs nothing to try. */
export async function scoreFiles(all: ReadFile[], more: Pick<FilesResult, "model" | "files" | "confirmed" | "same" | "skipped">): Promise<FilesResult> {
  const result: FilesResult = {
    ...more, read: 0, notRun: [], refused: [], text: { right: 0, of: 0 }, picture: { right: 0, of: 0 }, asked: { files: 0, fields: 0, of: 0 },
    outcomes: { recorded: 0, impossible: 0, aside: 0 }, wrong: [], mistakes: [], sweep: [], dollars: all.reduce((sum, f) => sum + f.read.dollars, 0),
  };
  const readings: { file: string; right: Right; reading: Reading; facts: Facts }[] = [];
  for (const { answer, picture, read } of all) {
    const [file, rate, names] = [answer.id, picture ? result.picture : result.text, namesOf(answer.right)];
    if ("failed" in read && read.again) {
      result.notRun.push({ file, why: read.failed });
      continue;
    }
    result.read++;
    rate.of += names.length;
    if ("failed" in read) {
      result.refused.push({ file, why: read.failed });
      continue;
    }
    const { reading } = read;
    const facts = factsOf(answer.company);
    readings.push({ file, right: answer.right, reading, facts });
    const settled = await settle(reading, answer.right, facts);
    result.outcomes[settled.outcome]++;
    result.asked.of += names.length;
    result.asked.fields += settled.asked.length;
    if (settled.asked.length > 0) result.asked.files++;
    if (settled.wrong.length > 0) result.wrong.push({ file, fields: settled.wrong });
    const found = new Map(fieldsOf(reading.invoice).map((f) => [f.name, f]));
    for (const name of names) {
      const f = found.get(name);
      const right = rightOf(answer.right, name);
      if (f && equal(f.field.text === null ? null : (READ[f.kind](f.field.text) ?? null), right)) rate.right++;
      else result.mistakes.push({ file, name, right: plain(typeof right === "number" && !name.endsWith("quantity") ? String(right / 100) : String(right ?? "for a person")), read: plain(f?.field.text ?? "nothing"), confidence: f ? String(f.field.confidence) : "-", asked: settled.asked.includes(name) });
    }
  }
  for (const [name, sure] of [["as set in shared/src/extracted.ts", SURE_ENOUGH], ...SWEEP.map((bar) => [String(bar), everyKind(bar)] as const)] as [string, Record<Kind, number>][]) {
    const each = await Promise.all(readings.map((r) => settle(r.reading, r.right, r.facts, sure)));
    result.sweep.push({ name, fields: each.reduce((n, s) => n + s.asked.length, 0), files: each.filter((s) => s.asked.length > 0).length, wrong: each.reduce((n, s) => n + s.wrong.length, 0) });
  }
  return result;
}

// What is kept on disk is the reading itself, never its score.
const Kept = z.object({ id: z.string(), sha256: z.string(), read: z.object({ reading: Reading, dollars: z.number(), turns: z.number(), input_tokens: z.number(), output_tokens: z.number(), request_ids: z.array(z.string()) }) });
function versionOfReader(label: string): string {
  const code = createHash("sha256").update(`${label}\n${agent.reader_instructions}\n${JSON.stringify(policies.reading_budget)}`);
  for (const file of ["reader.ts", "pages.ts", "tools.ts", "groq-model.ts", "anthropic-model.ts"]) code.update(readFileSync(join(EVALS, "../agent/src", file)));
  // The threshold is not in here: it changes no reading.
  return code.update(JSON.stringify(z.toJSONSchema(Reading))).digest("hex").slice(0, 12);
}

export interface FilesOptions {
  ids?: string[] | undefined;
  /** Uses the readings that are on disk already for exactly this version of the reader. */
  resume?: boolean;
  pauseMs?: number;
  folder?: string;
  onRun?: (line: string) => void;
}
export async function runFiles(reader: Reader, { ids, resume = false, pauseMs = 0, folder = join(EVALS, "results"), onRun }: FilesOptions = {}): Promise<FilesResult> {
  const answers = readAnswers();
  const chosen = answers.filter((a) => !ids || ids.includes(a.id));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `files-${reader.real ? "model" : reader.label.replace(/[^a-z]+/g, "-").replace(/-$/, "")}-${versionOfReader(reader.label)}.jsonl`);
  const old = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => Kept.parse(JSON.parse(line))) : [];
  const again = (a: FileAnswer) => !resume && chosen.includes(a);
  // One file read again leaves the readings of the others where they are.
  const kept = old.filter((k) => answers.some((a) => a.id === k.id && a.sha256 === k.sha256 && !again(a)));
  writeFileSync(file, kept.map((k) => `${JSON.stringify(k)}\n`).join(""));

  const [all, same, skipped]: [ReadFile[], string[], string[]] = [[], [], []];
  for (const answer of chosen) {
    const bytes = readFileSync(join(FILES, answer.file));
    if (sha256Of(bytes) !== answer.sha256) throw new Error(`${answer.file} is not the file that its answers belong to. Run "npm run make-files".`);
    const picture = SAMPLES.find((s) => s.id === answer.id)?.picture !== undefined;
    // The portal knows a file by its bytes, one company at a time, and never has it read twice.
    if (chosen.some((a) => a !== answer && a.company === answer.company && a.sha256 === answer.sha256 && chosen.indexOf(a) < chosen.indexOf(answer))) same.push(answer.id);
    else if (picture && !reader.real) skipped.push(answer.id);
    else {
      let read: FileRead | undefined = kept.find((k) => k.id === answer.id)?.read;
      if (!read) {
        read = await readFile({ ...reader, bytes: new Uint8Array(bytes), system: readerSystem(agent, readCompany(answer.company).name), limits: policies.reading_budget });
        if ("reading" in read) appendFileSync(file, `${JSON.stringify({ id: answer.id, sha256: answer.sha256, read })}\n`);
        onRun?.(`${answer.id} file: ${"failed" in read ? `no reading, ${read.failed}` : "read"}  $${read.dollars.toFixed(5)}  ${answer.about}`);
        if (pauseMs > 0) await new Promise((done) => setTimeout(done, pauseMs));
      }
      all.push({ answer, picture, read });
    }
  }
  return scoreFiles(all, { model: reader.label, files: chosen.length, confirmed: chosen.filter((a) => a.confirmed_by).length, same, skipped });
}
