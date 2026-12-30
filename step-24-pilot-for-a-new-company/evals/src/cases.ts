// Reads the cases of the golden set, and turns one into the data of a company.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { decisionOf, MISMATCH_CODES, PERSON_CODES } from "../../agent/src/match.ts";
import type { Company } from "../../connector/db/company-ids.ts";
import { isCompanyName } from "../../shared/src/company-file.ts";
import type { CompanyData } from "../../connector/db/seed-ap.ts";

export const EVALS = join(import.meta.dirname, "..");
const BILLED = /^(\S+) x(\d+) @(\d+(?:\.\d{1,2})?)$/;
const COUNTED = /^(\S+) x(\d+)$/;
const Code = z.enum([...MISMATCH_CODES, ...PERSON_CODES]);

const Expected = z
  .strictObject({
    decision: z.enum(["match", "mismatch", "needs a person"]),
    /** Any one of these codes is right. */
    reasons: z.array(Code).min(1).optional(),
    /** In PKR: the total of a match, or the difference of a price, quantity or total mismatch. */
    amount: z.number().min(0).optional(),
  })
  .refine((e) => (e.decision === "match" ? !e.reasons && e.amount !== undefined : e.reasons?.every((code) => decisionOf(code) === e.decision)), "A match has an amount and no reason. Anything else has reasons that fit its decision.");
export type Expected = z.infer<typeof Expected>;

export const Case = z.strictObject({
  id: z.string().regex(/^[A-Z]{2}-[A-Z]\d{2,3}$/),
  title: z.string().min(1),
  note: z.string().min(1),
  /** One of the problems that step 1 planted. */
  planted: z.boolean().default(false),
  /** It marks an invoice ready to pay or applies a credit, so it runs more than once. */
  high_risk: z.boolean(),
  question: z.string().default("Triage all open supplier documents."),
  orders: z.array(z.strictObject({ id: z.string(), supplier: z.string(), status: z.enum(["approved", "received", "pending", "rejected"]).default("approved"), lines: z.array(z.string().regex(BILLED)).min(1) })),
  receipts: z.array(z.strictObject({ id: z.string(), order: z.string(), lines: z.array(z.string().regex(COUNTED)).min(1) })),
  invoices: z.array(z.strictObject({ id: z.string(), supplier: z.string(), form: z.string().default("Invoice"), order: z.string().nullable(), lines: z.array(z.string().regex(BILLED)).min(1), total: z.number().min(0), note: z.string().default("") })).min(1),
  /** The right answer for every open document. */
  expected: z.record(z.string(), Expected),
});
type Placed<T> = T & { company: Company; hash: string };
export type EvalCase = Placed<z.infer<typeof Case>>;

/** Every case of one folder. An error names the place of the mistake, never what the case holds. */
export function readCases<T extends z.infer<typeof Case> = z.infer<typeof Case>>(folder: string, schema: z.ZodType<T> = Case as unknown as z.ZodType<T>): Placed<T>[] {
  const file = z.strictObject({ company: z.string().refine(isCompanyName), cases: z.array(schema) });
  const cases = readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .flatMap((name) => {
      const wrong = (where: string): never => {
        throw new Error(`${name} is not a file of cases: ${where}`);
      };
      let raw: { cases?: unknown[] };
      try {
        raw = JSON.parse(readFileSync(join(folder, name), "utf8"));
      } catch {
        return wrong("it is not JSON");
      }
      const parsed = file.safeParse(raw);
      if (!parsed.success) return wrong(parsed.error.issues.map((i) => `${i.path.join(".")} (${i.code})`).join(", "));
      return parsed.data.cases.map((c, i): Placed<T> => {
        if (c.invoices.map((d) => d.id).sort().join() !== Object.keys(c.expected).sort().join()) wrong(`cases.${i} needs one expected answer for each document`);
        // The hash is of the case as a person read it. A changed case needs a new sign-off.
        return { ...c, company: parsed.data.company, hash: createHash("sha256").update(JSON.stringify([parsed.data.company, raw.cases![i]])).digest("hex").slice(0, 12) };
      });
    });
  const ids = cases.map((c) => c.id);
  if (new Set(ids).size !== ids.length) throw new Error("Two cases have the same id.");
  return cases;
}
/** golden/ holds the first two companies, and a folder of its own for each company that came in later. */
export const goldenFolders = (golden = join(EVALS, "golden")): string[] =>
  [golden, ...readdirSync(golden, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(golden, d.name)).sort()];
/** Every company's cases, or those of one. */
export function goldenCases(company?: Company): EvalCase[] {
  const cases = goldenFolders().flatMap((folder) => readCases(folder));
  if (new Set(cases.map((c) => c.id)).size !== cases.length) throw new Error("Two cases have the same id.");
  return company === undefined ? cases : cases.filter((c) => c.company === company);
}

const DATE = "2026-12-01";
/** The case as rows for the connector's own seed code. */
export function companyData(c: EvalCase): CompanyData {
  const billed = (text: string) => {
    const [, sku, quantity, price] = BILLED.exec(text)!;
    return { sku: sku!, quantity: Number(quantity), unit_price: Number(price) };
  };
  const suppliers = [...new Set([...c.orders, ...c.invoices].map((d) => d.supplier))].map((name, i) => ({ id: `S${i + 1}`, name }));
  const idOf = (name: string) => suppliers.find((s) => s.name === name)!.id;
  return {
    company: c.company,
    name: c.company,
    suppliers,
    purchase_orders: c.orders.map((o) => ({ id: o.id, supplier_id: idOf(o.supplier), date: DATE, status: o.status, lines: o.lines.map(billed) })),
    goods_receipts: c.receipts.map((r) => ({
      id: r.id,
      po_id: r.order,
      date: DATE,
      lines: r.lines.map((text) => {
        const [, sku, quantity] = COUNTED.exec(text)!;
        return { sku: sku!, quantity_received: Number(quantity) };
      }),
    })),
    invoices: c.invoices.map((d) => ({ id: d.id, supplier_id: idOf(d.supplier), form: d.form, date: DATE, due: "2026-12-31", po_id: d.order, status: "open", lines: d.lines.map(billed), total: d.total, note: d.note })),
  };
}
