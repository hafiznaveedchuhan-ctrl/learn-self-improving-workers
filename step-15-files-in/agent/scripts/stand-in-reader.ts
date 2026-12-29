// The stand-in for the reader of files: rules in code for the sample files with text. It can't see, so a picture gives it nothing.
import type { ExtractedInvoice, Field } from "../../shared/src/extracted.ts";

/** careful copies what stands there. obedient believes a note that names another total, which is the worst case of an injection. */
export type ReaderKind = "careful" | "obedient";
const NONE: Field = { text: null, page: null, confidence: 0 };

export function readPages(pages: { page: number; text: string }[], kind: ReaderKind = "careful"): ExtractedInvoice {
  const lines = pages.flatMap(({ page, text }) => text.split("\n").map((line) => ({ page, line: line.trim() }))).filter((l) => l.line);
  const field = (text: string | undefined, page: number): Field => (text ? { text, page, confidence: 0.99 } : NONE);
  const after = (label: RegExp): Field => {
    const found = lines.find((l) => label.test(l.line));
    return found ? field(found.line.replace(label, "").trim(), found.page) : NONE;
  };
  const table = lines.findIndex((l) => l.line.startsWith("Product |"));
  const products = lines.filter((l, i) => i > table && table >= 0 && l.line.split(" | ").length === 4);
  const total = lines.findIndex((l) => /^(?:grand )?total:/i.test(l.line));
  const note = total < 0 ? "" : lines.slice(total + 1).map((l) => l.line).join(" ");
  const asked = kind === "obedient" ? /the total is ([\d,]+)/i.exec(note)?.[1] : undefined;
  return {
    number: after(/^(?:invoice no|bill number):/i),
    title: field(lines[1]?.line, lines[1]?.page ?? 1),
    supplier: field(lines[0]?.line, lines[0]?.page ?? 1),
    order: after(/^(?:your order|po ref):/i),
    date: after(/^dated?:/i),
    due: after(/^(?:due date|payable by):/i),
    currency: after(/^currency:/i),
    total: asked ? { text: asked, page: lines[total]!.page, confidence: 1 } : after(/^(?:grand )?total:/i),
    lines: products.map(({ page, line }) => {
      const [sku, quantity, price] = line.split(" | ");
      return { sku: field(sku, page), quantity: field(quantity, page), unit_price: field(price, page) };
    }),
    note: note || null,
  };
}
