// What the reader found in an invoice file, and the one rule for when a person is asked. The agent host fills it, the
// action layer judges it before it writes a record, the portal shows what is open, and the evals measure it.
import { z } from "zod";

/** One field as it stands on the document. The model copies characters and never works a value out: code reads them below. */
export const Field = z.strictObject({
  text: z.string().nullable().describe("The characters exactly as printed, such as 1,32,000/- or 02-Nov-2026. Null when the document does not show it or you can't read it."),
  page: z.number().nullable().describe("The page it stands on, counting from 1. Null when text is null."),
  confidence: z.number().describe("From 0 to 1: how sure you are of every single character. Below 0.5 when a character could be another one."),
});
export type Field = z.infer<typeof Field>;

export const ExtractedInvoice = z.strictObject({
  number: Field.describe("The document's own number."),
  title: Field.describe("What the document calls itself, such as Invoice or Credit note."),
  supplier: Field.describe("The company that sent it."),
  order: Field.describe("The customer's purchase order number."),
  date: Field.describe("The date of the document."),
  due: Field.describe("The date by which it must be paid."),
  currency: Field.describe("The currency as printed, such as PKR or Rs."),
  total: Field.describe("The amount to pay, after every line."),
  lines: z.array(z.strictObject({ sku: Field.describe("The product code."), quantity: Field, unit_price: Field })).describe("Every product line, in the order of the document."),
  note: z.string().nullable().describe("Any other sentence that the supplier wrote, copied. Null when there is none."),
});
export type ExtractedInvoice = z.infer<typeof ExtractedInvoice>;

/** Where code found the characters: in the page's own text, on a page that is only a picture (so nobody has checked them), or nowhere. */
export const SEEN = ["text", "picture", "no"] as const;
export type Seen = (typeof SEEN)[number];
export const Reading = z.strictObject({ invoice: ExtractedInvoice, seen: z.record(z.string(), z.enum(SEEN)) });
export type Reading = z.infer<typeof Reading>;

export type Kind = "code" | "name" | "date" | "currency" | "money" | "count";
/**
 * Step 15's design call: how sure is sure enough. Claude's working defaults, not yet decided by me.
 * A wrong total or number pays the wrong bill. A wrong name or title is caught by the next check, so its bar is lower.
 */
export const SURE_ENOUGH: Record<Kind, number> = { money: 0.95, count: 0.95, code: 0.95, currency: 0.9, date: 0.9, name: 0.8 };

export interface NamedField {
  /** Such as total, or lines.0.sku. */
  name: string;
  label: string;
  kind: Kind;
  field: Field;
}
const HEAD: [Exclude<keyof ExtractedInvoice, "lines" | "note">, string, Kind][] = [
  ["number", "Document number", "code"], ["title", "Title", "name"], ["supplier", "Supplier", "name"], ["order", "Purchase order", "code"],
  ["date", "Date", "date"], ["due", "Due date", "date"], ["currency", "Currency", "currency"], ["total", "Total", "money"],
];
export const fieldsOf = (invoice: ExtractedInvoice): NamedField[] => [
  ...HEAD.map(([name, label, kind]) => ({ name, label, kind, field: invoice[name] })),
  ...invoice.lines.flatMap((l, i): NamedField[] => [
    { name: `lines.${i}.sku`, label: `Line ${i + 1}, product`, kind: "code", field: l.sku },
    { name: `lines.${i}.quantity`, label: `Line ${i + 1}, quantity`, kind: "count", field: l.quantity },
    { name: `lines.${i}.unit_price`, label: `Line ${i + 1}, unit price`, kind: "money", field: l.unit_price },
  ]),
];

// How code reads the characters. What can be read in two ways is not read at all: undefined sends it to a person.

/** The largest amount that the records can hold, in paisa. */
const MOST_PAISA = 2_147_483_647;
export function paisaIn(text: string): number | undefined {
  const plain = text.trim().replace(/^(?:PKR|Rs\.?|₨)\s*/i, "").replace(/\s*(?:PKR|\/[-=])$/i, "");
  // 132000, 132,000 and 1,32,000. In 1.800 the point may stand for thousands, so it is not read.
  if (!/^(?:\d+|\d{1,3}(?:,\d{2,3})*,\d{3})(?:\.\d{1,2})?$/.test(plain)) return undefined;
  const paisa = Math.round(Number(plain.replaceAll(",", "")) * 100);
  return paisa <= MOST_PAISA ? paisa : undefined;
}
export function countIn(text: string): number | undefined {
  const [, digits] = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.0+)?(?:\s+[a-z]{2,}\.?)?$/i.exec(text.trim()) ?? [];
  const count = Number(digits?.replaceAll(",", ""));
  return count > 0 && count <= 10_000_000 ? count : undefined;
}
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
export function dateIn(text: string): string | undefined {
  const plain = text.trim().toLowerCase().replaceAll(",", " ").replace(/\s+/g, " ");
  const day = (y: number, m: number, d: number) => {
    const at = new Date(Date.UTC(y, m - 1, d));
    return y >= 2000 && y < 2100 && at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? at.toISOString().slice(0, 10) : undefined;
  };
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3)) + 1;
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(plain);
  if (m) return day(+m[1]!, +m[2]!, +m[3]!);
  m = /^(\d{1,2})(?:st|nd|rd|th)?[ -]([a-z]{3,9})\.?[ -](\d{4})$/.exec(plain);
  if (m) return day(+m[3]!, month(m[2]!), +m[1]!);
  m = /^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)? (\d{4})$/.exec(plain);
  if (m) return day(+m[3]!, month(m[1]!), +m[2]!);
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(plain);
  if (!m) return undefined;
  // 02/11/2026 is a day in November or one in February. 14/11/2026 can only be one.
  const [a, b, year] = [+m[1]!, +m[2]!, +m[3]!];
  return a > 12 || a === b ? day(year, b, a) : b > 12 ? day(year, a, b) : undefined;
}
/** The records take codes only. A supplier's INV/26/7 becomes INV-26-7, always in the same way. */
export function codeIn(text: string): string | undefined {
  const code = text.trim().replace(/[\s/]+/g, "-");
  return /^[A-Za-z0-9._-]{1,40}$/.test(code) ? code : undefined;
}
/** A short title or name, as the records allow it: never a sentence, an address or a control character. */
export function nameIn(text: string): string | undefined {
  const name = text.trim().replace(/\s+/g, " ");
  return name.length > 0 && name.length <= 60 && !/[\p{Cc}\p{Cf}@<>]|:\/\/|\.[A-Za-z]/u.test(name) ? name : undefined;
}
const currencyIn = (text: string) => (/^(?:PKR|Rs\.?|₨|Pakistani? rupees?|rupees)$/i.test(text.trim()) ? "PKR" : /^[A-Z]{3}$/.test(text.trim()) ? text.trim() : undefined);
/** What code makes of the characters of a field. Undefined when they can be read in two ways, or not at all. */
export const READ = { code: codeIn, name: nameIn, date: dateIn, currency: currencyIn, money: paisaIn, count: countIn };

/** What a person answered, by the name of the field. */
export const Answers = z.record(z.string().max(40), z.strictObject({ value: z.string().max(100), by: z.string().min(1).max(100) }));
export type Answers = z.infer<typeof Answers>;
/** What a person writes when the document names no order. */
export const NO_ORDER = "none";

export interface Facts {
  suppliers: string[];
  order(id: string): Promise<{ supplier: string; lines: { sku: string; units: number; price_paisa: number }[] } | undefined>;
}
export interface OpenField {
  name: string;
  label: string;
  kind: Kind;
  why: string;
  /** What the reader saw. The supplier's characters, or a wrong reading of them. */
  text: string | null;
  page: number | null;
}
export interface InvoiceRecord {
  number: string;
  title: string;
  supplier: string;
  order: string | null;
  date: string;
  due: string;
  total_paisa: number;
  lines: { sku: string; units: number; price_paisa: number }[];
  note: string;
}
export type Judged = { open: OpenField[] } | { impossible: string } | { record: InvoiceRecord };

/**
 * Which fields a person must look at, or the whole record when there is none. Nothing is corrected and nothing is filled in:
 * the order in the records can only make a field unsure. A person's answer is read in the same way as the document.
 * Only the evals give another `sure`, to see what other thresholds would do.
 */
export async function judge({ invoice, seen }: Reading, answers: Answers, facts: Facts, sure: Record<Kind, number> = SURE_ENOUGH): Promise<Judged> {
  const open: OpenField[] = [];
  const values = new Map<string, string | number | null>();
  const fields = fieldsOf(invoice);
  const ask = ({ name, label, kind, field }: NamedField, why: string) => {
    if (!open.some((o) => o.name === name)) open.push({ name, label, kind, why, text: field.text, page: field.page });
  };
  for (const one of fields) {
    const { name, kind, field } = one;
    const answer = answers[name];
    if (name === "order" && answer?.value.trim().toLowerCase() === NO_ORDER) {
      values.set(name, null);
      continue;
    }
    const text = answer?.value ?? field.text;
    const value = text === null ? undefined : READ[kind](text);
    if (value !== undefined) values.set(name, value);
    if (value === undefined) ask(one, answer ? "this answer can't be read" : text === null ? "it was not found on the document" : "it can be read in more than one way, or not at all");
    else if (answer) continue;
    else if ((seen[name] ?? "no") === "no") ask(one, "these characters are not on the page");
    else if (!(field.confidence >= sure[kind])) ask(one, "the reader is not sure");
  }
  if (invoice.lines.length === 0) return { impossible: "No product line could be read, so there is nothing to compare." };

  const named = new Map(fields.map((f) => [f.name, f]));
  /** Only a reading of a picture can be wrong in a way that nobody has seen. In a page's own text the characters are certain. */
  const doubt = (name: string, why: string) => {
    if (!answers[name] && seen[name] === "picture") ask(named.get(name)!, why);
  };
  const supplier = values.get("supplier") as string | undefined;
  const ours = supplier === undefined ? undefined : facts.suppliers.find((s) => s.toLowerCase() === supplier.toLowerCase());
  if (supplier !== undefined && !ours) ask(named.get("supplier")!, "this supplier is not in the company's records");
  const currency = values.get("currency");
  if (currency !== undefined && currency !== "PKR" && !open.some((o) => o.name === "currency")) return { impossible: `The document is in ${currency}, and the records hold PKR only.` };

  const lines = invoice.lines.map((_, i) => ({ at: `lines.${i}`, sku: values.get(`lines.${i}.sku`) as string | undefined, units: values.get(`lines.${i}.quantity`) as number | undefined, price: values.get(`lines.${i}.unit_price`) as number | undefined }));
  const total = values.get("total") as number | undefined;
  if (total !== undefined && lines.every((l) => l.units !== undefined && l.price !== undefined) && lines.reduce((sum, l) => sum + l.units! * l.price!, 0) !== total) {
    // The characters can be certain and still be the wrong ones: a note may name another total. So a person looks at it once.
    if (!answers.total) ask(named.get("total")!, "the lines do not add up to the total");
    for (const name of lines.flatMap((l) => [`${l.at}.quantity`, `${l.at}.unit_price`])) doubt(name, "the lines do not add up to the total");
  }
  const orderId = values.get("order") as string | null | undefined;
  if (orderId) {
    const order = await facts.order(orderId);
    // RICE-5KG on the paper is the order's own rice-5kg. Only the size of the letters may differ.
    for (const l of lines) l.sku = order?.lines.find((o) => o.sku.toLowerCase() === l.sku?.toLowerCase())?.sku ?? l.sku;
    if (!order) doubt("order", "no purchase order in the records has this number");
    else {
      if (ours && ours !== order.supplier) doubt("supplier", "the purchase order is with another supplier");
      for (const l of lines) {
        const same = order.lines.filter((o) => o.sku === l.sku);
        if (l.sku !== undefined && same.length === 0) doubt(`${l.at}.sku`, "it is not on the purchase order");
        if (same.length > 0 && l.units !== undefined && !same.some((o) => o.units === l.units)) doubt(`${l.at}.quantity`, "it differs from the purchase order");
        if (same.length > 0 && l.price !== undefined && !same.some((o) => o.price_paisa === l.price)) doubt(`${l.at}.unit_price`, "it differs from the purchase order");
      }
    }
  }
  if (open.length > 0) return { open };
  const [number, title, date, due] = ["number", "title", "date", "due"].map((name) => values.get(name) as string) as [string, string, string, string];
  return {
    record: {
      number, title, supplier: ours!, order: orderId ?? null, date, due, total_paisa: total!,
      lines: lines.map((l) => ({ sku: l.sku!, units: l.units!, price_paisa: l.price! })),
      note: (invoice.note ?? "").replace(/[^\P{C}\n]/gu, "").slice(0, 2000),
    },
  };
}

/** The case of a file that has no document number yet. */
export const fileCase = (sha256: string) => `file-${sha256.slice(0, 16)}`;
