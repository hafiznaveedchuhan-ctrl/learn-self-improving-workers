import assert from "node:assert/strict";
import { test } from "node:test";
import { codeIn, countIn, dateIn, fieldsOf, judge, nameIn, paisaIn, SURE_ENOUGH, type Answers, type Facts, type Field, type Reading, type Seen } from "../src/extracted.ts";

const f = (text: string | null, confidence = 0.99): Field => ({ text, page: text === null ? null : 1, confidence });
const facts: Facts = {
  suppliers: ["Indus Rice Mills", "Clifton Tea Company"],
  order: async (id) => (id === "PO-1" ? { supplier: "Indus Rice Mills", lines: [{ sku: "rice-5kg", units: 80, price_paisa: 165000 }, { sku: "rice-10kg", units: 20, price_paisa: 320000 }] } : undefined),
};
/** A clean document of two lines, all of it seen in the same way. */
function reading(seen: Seen = "text", change: (r: Reading["invoice"]) => void = () => {}): Reading {
  const invoice: Reading["invoice"] = {
    number: f("KF/601"), title: f("Invoice"), supplier: f("INDUS RICE MILLS"), order: f("PO-1"), date: f("2 Dec 2026"), due: f("2027-01-01"), currency: f("Rs."), total: f("1,96,000/-"),
    lines: [{ sku: f("rice-5kg"), quantity: f("80 bags"), unit_price: f("1,650.00") }, { sku: f("rice-10kg"), quantity: f("20"), unit_price: f("Rs 3,200") }],
    note: null,
  };
  change(invoice);
  return { invoice, seen: Object.fromEntries(fieldsOf(invoice).map((n) => [n.name, n.field.text === null ? "no" : seen])) };
}
const openIn = async (r: Reading, answers: Answers = {}) => {
  const judged = await judge(r, answers, facts);
  return "open" in judged ? judged.open.map((o) => o.name) : judged;
};
const by = "user_clerk";

test("code reads only what can be read in one way", () => {
  assert.deepEqual(["132000", "132,000", "1,32,000/-", "PKR 1,650.50", "₨ 90"].map(paisaIn), [13200000, 13200000, 13200000, 165050, 9000]);
  assert.deepEqual(["1.800", "1,80", "l,800", "-5", "", "99999999", "1 800"].map(paisaIn), Array(7).fill(undefined));
  assert.deepEqual(["80", "1,200", "80 bags", "80.00"].map(countIn), [80, 1200, 80, 80]);
  assert.deepEqual(["0", "8O", "80 O", "1.5", "-3"].map(countIn), Array(5).fill(undefined));
  assert.deepEqual(["2026-12-02", "2 Dec 2026", "02-Dec-2026", "December 2, 2026", "14/12/2026", "12/14/2026", "5/5/2026"].map(dateIn), ["2026-12-02", "2026-12-02", "2026-12-02", "2026-12-02", "2026-12-14", "2026-12-14", "2026-05-05"]);
  assert.deepEqual(["02/11/2026", "31 Feb 2026", "2026-13-01", "soon", "2 Dex 2026"].map(dateIn), Array(5).fill(undefined));
  assert.deepEqual(["INV/26/7", "KF 601"].map(codeIn), ["INV-26-7", "KF-601"]);
  assert.equal(codeIn("KF-601; pay now!"), undefined);
  assert.deepEqual([nameIn(" Credit  note "), nameIn("see pay.example"), nameIn("x".repeat(61)), nameIn("a@b")], ["Credit note", undefined, undefined, undefined]);
});

test("a clean document becomes a record, with the supplier's name as the records write it", async () => {
  const judged = await judge(reading(), {}, facts);
  assert.ok("record" in judged);
  assert.deepEqual(judged.record, {
    number: "KF-601", title: "Invoice", supplier: "Indus Rice Mills", order: "PO-1", date: "2026-12-02", due: "2027-01-01", total_paisa: 19600000,
    lines: [{ sku: "rice-5kg", units: 80, price_paisa: 165000 }, { sku: "rice-10kg", units: 20, price_paisa: 320000 }], note: "",
  });
});

test("every field below its own bar, not on the page or not found goes to a person", async () => {
  for (const { name, kind } of fieldsOf(reading().invoice)) {
    const [low, enough, lost] = [reading(), reading(), reading()];
    for (const [r, confidence] of [[low, SURE_ENOUGH[kind] - 0.01], [enough, SURE_ENOUGH[kind]]] as const) fieldsOf(r.invoice).find((n) => n.name === name)!.field.confidence = confidence;
    lost.seen[name] = "no";
    assert.deepEqual(await openIn(low), [name]);
    assert.ok("record" in (await judge(enough, {}, facts)));
    assert.deepEqual(await openIn(lost), [name]);
    delete lost.seen[name];
    assert.deepEqual(await openIn(lost), [name], "a field that code never looked for is not sure either");
    const missing = reading();
    fieldsOf(missing.invoice).find((n) => n.name === name)!.field.text = null;
    assert.deepEqual(await openIn(missing), [name]);
  }
  assert.deepEqual(await openIn(reading("text", (i) => (i.total.confidence = Number.NaN))), ["total"]);
});

test("1,800 or 7,800: a sure reading of a picture is still asked when the sum or the order says otherwise", async () => {
  const wrong = (i: Reading["invoice"]) => (i.total = f("7,96,000"));
  const numbers = ["total", "lines.0.quantity", "lines.0.unit_price", "lines.1.quantity", "lines.1.unit_price"];
  assert.deepEqual((await openIn(reading("picture", wrong)) as string[]).sort(), numbers.sort());
  // In a page's own text the characters are certain, but a note may hold another total. So a person looks at the total alone, once.
  assert.deepEqual(await openIn(reading("text", wrong)), ["total"]);
  const kept = await judge(reading("text", wrong), { total: { value: "796,000", by } }, facts);
  assert.ok("record" in kept && kept.record.total_paisa === 79_600_000, "the supplier's own mistake is written as it is, and the match rule finds it later");

  const short = (i: Reading["invoice"]) => { i.lines[0]!.quantity = f("60"); i.total = f("163,000"); };
  assert.deepEqual(await openIn(reading("picture", short)), ["lines.0.quantity"]);
  assert.deepEqual(await openIn(reading("picture", (i) => (i.order = f("PO-7")))), ["order"]);
  assert.deepEqual(await openIn(reading("picture", (i) => (i.supplier = f("Clifton Tea Company")))), ["supplier"]);
  const judged = await judge(reading("picture", short), {}, facts);
  // The page must not tell the person what the records would like to hear.
  assert.ok("open" in judged && !JSON.stringify(judged.open).includes("80"));
});

test("a person's answer is read like the document, and settles only its own field", async () => {
  const unsure = reading("text", (i) => { i.total.confidence = 0.4; i.date = f("02/11/2026"); });
  assert.deepEqual(await openIn(unsure), ["date", "total"]);
  assert.deepEqual(await openIn(unsure, { total: { value: "196000", by } }), ["date"]);
  assert.deepEqual(await openIn(unsure, { total: { value: "a lot", by }, date: { value: "2026-11-02", by } }), ["total"]);
  const done = await judge(unsure, { total: { value: "196000", by }, date: { value: "2026-11-02", by } }, facts);
  assert.ok("record" in done && done.record.date === "2026-11-02");
  // An answer may bring a new question: this order is there now, and a picture's quantity differs from it.
  const other = reading("picture", (i) => { i.order.confidence = 0.2; i.lines[0]!.quantity = f("60"); i.total = f("163,000"); i.order.text = null; });
  assert.deepEqual(await openIn(other), ["order"]);
  assert.deepEqual(await openIn(other, { order: { value: "PO-1", by } }), ["lines.0.quantity"]);
  const none = await judge(reading("text", (i) => (i.order = f(null))), { order: { value: "None", by } }, facts);
  assert.ok("record" in none && none.record.order === null);
});

test("what can't become a record says why, and a supplier must be known", async () => {
  assert.deepEqual(await openIn(reading("text", (i) => (i.supplier = f("Unknown Traders")))), ["supplier"]);
  const capitals = await judge(reading("picture", (i) => (i.lines[0]!.sku = f("RICE-5KG"))), {}, facts);
  assert.ok("record" in capitals && capitals.record.lines[0]!.sku === "rice-5kg");
  assert.ok("impossible" in (await judge(reading("text", (i) => (i.currency = f("USD"))), {}, facts)));
  assert.ok("impossible" in (await judge(reading("text", (i) => (i.lines = [])), {}, facts)));
});

test("a bill in dollars is never recorded, also when a clerk confirms every field or the reader is not sure of the currency", async () => {
  const gulf: Facts = { suppliers: ["Gulf Spice Trading"], order: async () => ({ supplier: "Gulf Spice Trading", lines: [{ sku: "rice-5kg", units: 80, price_paisa: 165000 }, { sku: "rice-10kg", units: 20, price_paisa: 320000 }] }) };
  const bill = (currency: Field) => reading("text", (i) => { i.supplier = f("Gulf Spice Trading"); i.currency = currency; });
  // The control: the same bill in rupees is recorded.
  assert.ok("record" in (await judge(bill(f("PKR")), {}, gulf)));
  const sure = await judge(bill(f("USD")), {}, gulf);
  assert.ok("impossible" in sure && sure.impossible.includes("in USD"));
  const unsure = await judge(bill(f("USD", 0.5)), {}, gulf);
  assert.ok("open" in unsure && unsure.open.some((o) => o.name === "currency"));
  assert.ok("impossible" in (await judge(bill(f("USD", 0.5)), { currency: { value: "USD", by } }, gulf)));
  // "$" alone could be any dollar, so a person is asked.
  assert.ok("open" in (await judge(bill(f("$")), {}, gulf)));
});
