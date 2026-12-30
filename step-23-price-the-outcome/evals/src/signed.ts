// Which cases a person has confirmed. The record is the table in golden/README.md, and only scripts/sign-off.ts writes it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVALS, type EvalCase } from "./cases.ts";

export const SIGNED_FILE = join(EVALS, "golden/README.md");
const ROW = /^\| ([A-Z]{2}-[A-Z]\d{2,3}) \| ([0-9a-f]{12}) \| (\d{4}-\d{2}-\d{2}) \|$/gm;

export const signedIn = (text: string) => new Map([...text.matchAll(ROW)].map(([, id, hash, date]) => [id!, { hash: hash!, date: date! }]));
/** A case that was changed after its sign-off is not confirmed any more. */
export function confirmed(cases: EvalCase[], text = readFileSync(SIGNED_FILE, "utf8")): EvalCase[] {
  const signed = signedIn(text);
  return cases.filter((c) => signed.get(c.id)?.hash === c.hash);
}
