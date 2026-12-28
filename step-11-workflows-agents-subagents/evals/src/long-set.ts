// The long golden set: 60 of the 600 documents of a month's end, 20 from each third, for a person to confirm.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { monthEnd, type RightAnswer } from "../../connector/db/month-end.ts";
import { EVALS } from "./cases.ts";

export const LONG_FILE = join(EVALS, "long/karachi-foods.json");
export const LONG_README = join(EVALS, "long/README.md");
const PER_THIRD = 20;

export interface LongDocument {
  document: string;
  third: 1 | 2 | 3;
  /** Everything a person needs to check the answer. */
  facts: string[];
  expected: Omit<RightAnswer, "document" | "planted">;
}

/** Made by the generator, so it can't drift from the data that a run sees. */
export function buildLongSet(): LongDocument[] {
  const { data, answers } = monthEnd();
  const nameOf = (id: string) => data.suppliers.find((s) => s.id === id)!.name;
  const size = answers.length / 3;
  return ([1, 2, 3] as const).flatMap((third) => {
    const own = answers.slice((third - 1) * size, third * size);
    // First one of each planted problem, then two more rounds, then matches. So every third has every kind.
    const byKind = Map.groupBy(own, (a) => a.planted);
    const problems = [0, 1].flatMap((round) => [...byKind].flatMap(([kind, list]) => (kind === "match" ? [] : (list[round] ?? []))));
    const chosen = [...problems.slice(0, PER_THIRD - 5), ...byKind.get("match")!].slice(0, PER_THIRD);
    return chosen
      .sort((a, b) => (a.document < b.document ? -1 : 1))
      .map(({ document, planted: _, ...expected }): LongDocument => {
        const d = data.invoices.find((i) => i.id === document)!;
        const order = data.purchase_orders.find((o) => o.id === d.po_id);
        const lines = (list: { sku: string; quantity: number; unit_price: number }[]) => list.map((l) => `${l.quantity} x ${l.sku} at ${l.unit_price}`).join(", ");
        const others = data.invoices.filter((o) => o.id !== document && o.po_id !== null && o.po_id === d.po_id).map((o) => o.id);
        return {
          document,
          third,
          facts: [
            `${d.form} from ${nameOf(d.supplier_id)}, order ${d.po_id ?? "none"}: ${lines(d.lines)}, total ${d.total}`,
            order ? `Order ${order.id} with ${nameOf(order.supplier_id)}, ${order.status}: ${lines(order.lines)}` : "No such order in the records",
            ...data.goods_receipts.filter((r) => r.po_id === d.po_id).map((r) => `Received ${r.id}: ${r.lines.map((l) => `${l.quantity_received} x ${l.sku}`).join(", ")}`),
            ...(others.length > 0 ? [`Same order on ${others.join(", ")}`] : []),
          ],
          expected,
        };
      });
  });
}
export const readLongSet = () => JSON.parse(readFileSync(LONG_FILE, "utf8")) as LongDocument[];
export const longHash = (set: LongDocument[]) => createHash("sha256").update(JSON.stringify(set)).digest("hex").slice(0, 12);
/** Only scripts/long-set.ts writes this line, after a person said yes. */
export const longConfirmed = (set = readLongSet(), text = readFileSync(LONG_README, "utf8")) => text.includes(`Confirmed by a person: ${longHash(set)}`);
