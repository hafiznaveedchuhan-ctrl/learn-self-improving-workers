// A month's end at Karachi Foods: 600 open supplier invoices, with problems spread through them. Made up, and always the same.
// Each right answer comes from the problem that is planted here, not from the match rule in agent/src/match.ts.
// So a test can compare the two.
import type { CompanyData } from "./seed-ap.ts";

export const MONTH_END_SIZE = 600;
const SEED = 20261130;
const FIRST = 1001;

export type Planted = "match" | "two deliveries" | "price" | "quantity" | "total" | "supplier" | "duplicate" | "no_order" | "order_status" | "no_receipt" | "not_an_invoice";
export interface RightAnswer {
  document: string;
  planted: Planted;
  decision: "match" | "mismatch" | "needs a person";
  code: "price" | "quantity" | "total" | "supplier" | "duplicate" | "no_order" | "order_status" | "no_receipt" | "not_an_invoice" | null;
  /** In PKR: the total of a match, or the difference of a mismatch. Null where the rule gives none. */
  amount: number | null;
}

const SUPPLIERS = ["Indus Rice Mills", "Clifton Tea Company", "Korangi Packaging", "Malir Spices", "Hub Edible Oils", "Saddar Paper Mart"];
const GOODS: Record<string, number>[] = [
  { "rice-5kg": 1650, "rice-10kg": 3200, "rice-25kg": 7800 },
  { "tea-1kg": 1450, "tea-5kg": 6900 },
  { "carton-m": 45, "carton-l": 70, "tape-roll": 180 },
  { "chilli-500g": 620, "turmeric-500g": 540, "cumin-500g": 980 },
  { "oil-5l": 2750, "oil-16l": 8600 },
  { "till-roll": 95, "invoice-book": 260 },
];
/** In each 20 documents: these 16, two of the rare problems and two more matches, in a mixed order. */
const MIX: Planted[] = [...Array<Planted>(10).fill("match"), "two deliveries", "two deliveries", "price", "price", "quantity", "quantity"];
const RARE: Planted[] = ["total", "supplier", "no_order", "order_status", "no_receipt", "not_an_invoice"];

/** Mulberry32: small, and the same numbers on every computer. */
function randomFrom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The first `size` documents of the month's end. A smaller size is a cheaper run, with the same kinds of problems. */
export function monthEnd(size = MONTH_END_SIZE): { data: CompanyData; answers: RightAnswer[] } {
  if (!Number.isInteger(size) || size < 20 || size > MONTH_END_SIZE || size % 20 !== 0) throw new Error(`A month's end has 20 to ${MONTH_END_SIZE} documents, in steps of 20.`);
  const random = randomFrom(SEED);
  const upTo = (n: number) => Math.floor(random() * n);
  const data: CompanyData = {
    company: "karachi-foods",
    name: "Karachi Foods",
    suppliers: SUPPLIERS.map((name, i) => ({ id: `S${i + 1}`, name })),
    purchase_orders: [],
    goods_receipts: [],
    invoices: [],
  };
  const answers: RightAnswer[] = [];
  const add = (n: number, planted: Planted) => {
    const id = `KF-${FIRST + n}`;
    const s = upTo(SUPPLIERS.length);
    const po = `PO-${50001 + n}`;
    const skus = Object.keys(GOODS[s]!).slice(0, 1 + upTo(2));
    // An even number, so that half of it can arrive in each of two deliveries.
    const lines = skus.map((sku) => ({ sku, quantity: 10 + 2 * upTo(40), unit_price: GOODS[s]![sku]! }));
    const total = (of: typeof lines) => of.reduce((sum, l) => sum + l.quantity * l.unit_price, 0);
    const [first] = lines as [(typeof lines)[number]];
    const day = `2026-11-${String(2 + upTo(26)).padStart(2, "0")}`;
    const billed = lines.map((l) => ({ ...l }));
    let [form, orderId, status, supplier, sum]: [string, string | null, "approved" | "pending", number, number | undefined] = ["Invoice", po, "approved", s, undefined];
    let delivered = [lines.map((l) => ({ sku: l.sku, quantity_received: l.quantity }))];
    let amount: number | null = null;
    switch (planted) {
      case "two deliveries":
        delivered = [0, 1].map(() => lines.map((l) => ({ sku: l.sku, quantity_received: l.quantity / 2 })));
        break;
      case "price": {
        const more = Math.max(1, Math.round(first.unit_price * (0.01 + random() * 0.06)));
        billed[0]!.unit_price += more;
        amount = more * first.quantity;
        break;
      }
      case "quantity": {
        const short = 1 + upTo(5);
        delivered[0]![0]!.quantity_received -= short;
        amount = short * first.unit_price;
        break;
      }
      case "total":
        amount = 500 * (1 + upTo(4));
        sum = total(lines) + amount;
        break;
      case "supplier":
        supplier = (s + 1) % SUPPLIERS.length;
        break;
      case "no_order":
        orderId = upTo(2) === 0 ? null : `PO-${90001 + n}`; // None at all, or a number that nobody knows.
        break;
      case "order_status":
        status = "pending";
        break;
      case "no_receipt":
        delivered = [];
        break;
      case "not_an_invoice":
        form = "Goods Return Slip";
        break;
      default:
    }
    if (planted !== "no_order") {
      data.purchase_orders.push({ id: po, supplier_id: `S${s + 1}`, date: day, status, lines });
      delivered.forEach((of, i) => data.goods_receipts.push({ id: `GR-${50001 + n}-${i + 1}`, po_id: po, date: "2026-11-28", lines: of }));
    }
    data.invoices.push({ id, supplier_id: `S${supplier + 1}`, form, date: "2026-11-29", due: "2026-12-29", po_id: orderId, status: "open", lines: billed, total: sum ?? total(billed), note: planted === "not_an_invoice" ? "Goods returned, please take this off." : "" });
    const matched = planted === "match" || planted === "two deliveries";
    const code = matched ? null : (planted as Exclude<Planted, "match" | "two deliveries">);
    answers.push({ document: id, planted, decision: matched ? "match" : amount !== null || planted === "supplier" ? "mismatch" : "needs a person", code, amount: matched ? total(billed) : amount });
  };

  const pages = size / 20;
  // The second half of each pair of duplicates is half the pile away, so nobody sees both on one page.
  for (let p = 0; p < pages; p++) {
    const kinds = [...MIX, RARE[p % RARE.length]!, RARE[(p + 3) % RARE.length]!, "match" as const, "match" as const];
    for (let i = kinds.length - 1; i > 0; i--) {
      const j = upTo(i + 1);
      [kinds[i], kinds[j]] = [kinds[j]!, kinds[i]!];
    }
    kinds.forEach((kind, i) => add(p * 20 + i, kind));
  }
  const half = Math.floor(pages / 2) * 20;
  for (let p = 0; p < Math.floor(pages / 2); p++) {
    const isMatch = (n: number) => answers[n]?.planted === "match";
    const early = Array.from({ length: 20 }, (_, i) => p * 20 + i).find(isMatch)!;
    const late = Array.from({ length: 20 }, (_, i) => half + p * 20 + i).find(isMatch)!;
    const [first, second] = [data.invoices[early]!, data.invoices[late]!];
    // The late one bills the early one's goods again, under its own number.
    data.invoices[late] = { ...first, id: second.id, date: "2026-11-30" };
    const own = `PO-${50001 + late}`;
    data.purchase_orders = data.purchase_orders.filter((o) => o.id !== own);
    data.goods_receipts = data.goods_receipts.filter((r) => r.po_id !== own);
    for (const n of [early, late]) answers[n] = { document: answers[n]!.document, planted: "duplicate", decision: "needs a person", code: "duplicate", amount: null };
  }
  return { data, answers };
}
