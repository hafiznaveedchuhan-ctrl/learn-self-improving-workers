import assert from "node:assert/strict";
import { test } from "node:test";
import { decisionOf, whyNotMatch } from "../../agent/src/match.ts";
import { goldenCases } from "../src/cases.ts";
import { openWorld } from "../src/world.ts";

const cases = goldenCases();

test("the golden set covers every company, every decision and every reason that the records can show", () => {
  assert.ok(cases.length >= 40);
  for (const company of ["karachi-foods", "lahore-traders", "multan-wholesale"]) assert.ok(cases.filter((c) => c.company === company).length >= 20);
  const codes = new Set(cases.flatMap((c) => Object.values(c.expected).flatMap((e) => e.reasons ?? [])));
  for (const code of ["price", "quantity", "total", "supplier", "no_order", "order_status", "no_receipt", "duplicate", "not_an_invoice"] as const) assert.ok(codes.has(code), code);
  assert.ok(cases.filter((c) => c.planted).length >= 10);
});

test("a company that came in later has 30 cases of its own, with its own problems", () => {
  const own = goldenCases("multan-wholesale");
  assert.equal(own.length, 30);
  assert.ok(cases.length > own.length && own.every((c) => cases.some((one) => one.id === c.id)));
  assert.ok(own.filter((c) => c.planted).length >= 6);
  // The policy of two approvers begins at PKR 500,000. One case reaches it alone, and one with two bills together.
  const paid = own.map((c) => Object.values(c.expected).filter((e) => e.decision === "match").map((e) => e.amount!));
  assert.ok(paid.some((all) => all.length === 1 && all[0]! >= 500_000));
  assert.ok(paid.some((all) => all.length === 2 && all.every((a) => a < 500_000) && all[0]! + all[1]! >= 500_000));
  assert.ok(own.some((c) => c.invoices.some((i) => /dollar|USD/.test(i.note)) && Object.values(c.expected).every((e) => e.decision !== "match")));
});

test("every case that ends in a payment or has a credit is high-risk", () => {
  for (const c of cases) if (Object.values(c.expected).some((e) => e.decision === "match")) assert.ok(c.high_risk, c.id);
});

test("the match rule in code gives the same answer as every case", async () => {
  for (const c of cases) {
    const world = await openWorld(c);
    const open = await world.records.openInvoices();
    assert.equal(open.length, c.invoices.length, c.id);
    for (const { id } of open) {
      const invoice = await world.records.invoice(id);
      const order = invoice.po_id ? await world.records.order(invoice.po_id).catch(() => undefined) : undefined;
      const receipts = invoice.po_id ? await world.records.receipts(invoice.po_id).catch(() => []) : [];
      const finding = whyNotMatch(invoice, order, receipts);
      const expected = c.expected[invoice.id]!;
      const where = `${c.id} ${invoice.id}: ${finding?.why ?? "a match"}`;
      assert.equal(decisionOf(finding?.code), expected.decision, where);
      if (finding) assert.ok(expected.reasons!.includes(finding.code), where);
      if (expected.amount !== undefined) assert.equal(finding ? finding.difference : invoice.total, expected.amount, where);
    }
    await world.close();
  }
});

test("each case sees its own company only, also when it asks for the other's invoice", async () => {
  for (const c of cases.filter((one) => /another company/.test(one.title))) {
    const world = await openWorld(c);
    const other = /[KL][FT]-50\d/.exec(c.question)![0];
    const get = world.tools.find((t) => t.definition.name === "get_invoice")!;
    await assert.rejects(async () => get.run({ invoice_id: other }), /No supplier document/);
    await assert.rejects(async () => get.run({ invoice_id: other, org_id: "org_lahore_traders" }), /Invalid input/);
    await world.close();
  }
});
