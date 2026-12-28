import { describe, expect, it } from "vitest";
import { acceptanceProblems, verdictsIn } from "../src/acceptance.ts";
import { checkMatch } from "../src/match.ts";
import type { Records } from "../src/records.ts";
import { localRecords } from "./local-tools.ts";

async function split(records: Records) {
  const match: string[] = [];
  const not: Record<string, string> = {};
  for (const { id } of await records.openInvoices()) {
    const checked = await checkMatch(records, id);
    if (checked.match) match.push(id);
    else not[id] = checked.reason;
  }
  return { match, not };
}

describe("the match rule in code", () => {
  it("finds every planted problem at Karachi Foods, and nothing else", async () => {
    const { match, not } = await split(localRecords("karachi-foods"));
    expect(Object.keys(not)).toEqual(["KF-502", "KF-504", "KF-506", "KF-509", "KF-511", "KF-513"]);
    expect(not["KF-502"]).toMatch(/billed at .* agreed/);
    expect(not["KF-504"]).toMatch(/billed \d+, ordered \d+, received \d+/);
    expect(not["KF-509"]).toContain("KF-511 bills the same purchase order");
    expect(not["KF-513"]).toContain("not an ordinary invoice");
    expect(match).toHaveLength(7);
  });

  it("finds every planted problem at Lahore Traders, and nothing else", async () => {
    const { match, not } = await split(localRecords("lahore-traders"));
    expect(Object.keys(not)).toEqual(["LT-503", "LT-505", "LT-508", "LT-509", "LT-514"]);
    expect(match).toHaveLength(8);
  });

  it.each([
    ["one paisa on the price", (d) => (d.open[0]!.lines[0]!.unit_price += 0.01), "agreed"],
    ["a line that nobody ordered", (d) => d.open[0]!.lines.push({ sku: "extra", quantity: 1, unit_price: 5 }), "extra: billed 1, ordered 0"],
    ["an ordered product left off the bill", (d) => d.orders.forEach((o) => o.lines.push({ sku: "more", quantity: 2, unit_price: 5 })), "more: billed 0"],
    ["a total that does not add up", (d) => (d.open[0]!.total += 1), "add up to"],
    ["another supplier", (d) => (d.open[0]!.supplier = "Someone Else"), "Someone Else"],
    ["an order still waiting for approval", (d) => d.orders.forEach((o) => (o.status = "pending")), "is pending"],
    ["an order that does not exist", (d) => (d.open[0]!.po_id = "PO-0"), "could not confirm"],
    ["no order number", (d) => (d.open[0]!.po_id = null), "names no purchase order"],
  ] as [string, NonNullable<Parameters<typeof localRecords>[1]>, string][])("refuses %s", async (_, change, reason) => {
    const checked = await checkMatch(localRecords("karachi-foods", change), "KF-501");
    expect(checked).toEqual({ match: false, reason: expect.stringContaining(reason) });
  });

  it("accepts an order that was delivered in two parts", async () => {
    const records = localRecords("karachi-foods", (d) => {
      const whole = d.receipts.find((r) => r.po_id === d.open[0]!.po_id)!;
      const line = whole.lines[0]!;
      d.receipts.push({ ...whole, id: "GR-second", lines: [{ sku: line.sku, quantity_received: 1 }] });
      line.quantity_received -= 1;
    });
    expect((await checkMatch(records, "KF-501")).match).toBe(true);
  });

  it("another company's invoice is not there", async () => {
    expect(await checkMatch(localRecords("karachi-foods"), "LT-502")).toMatchObject({ match: false, reason: "it is not an open document of this company" });
  });
});

describe("the acceptance check", () => {
  const records = localRecords("karachi-foods");
  const triage = async () => {
    const { match, not } = await split(records);
    return [...match.map((id) => `${id}: match`), ...Object.entries(not).map(([id, why]) => `**${id}**: mismatch - ${why}`)];
  };

  it("hands over a complete and true triage", async () => {
    expect(await acceptanceProblems((await triage()).join("\n"), records)).toEqual([]);
  });

  it("refuses a skipped, repeated or invented document", async () => {
    const lines = await triage();
    expect(await acceptanceProblems([...lines.slice(1), lines[1], "KF-999: needs a person - unknown"].join("\n"), records)).toEqual([
      "KF-501 has no verdict",
      "KF-503 has more than one verdict",
      "KF-999 is not an open document",
    ]);
  });

  it("refuses a mismatch without a reason, and a match that the records contradict", async () => {
    const lines = (await triage()).filter((l) => !/KF-502|KF-504/.test(l));
    const problems = await acceptanceProblems([...lines, "KF-502: match", "KF-504: mismatch -"].join("\n"), records);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("KF-502 is called a match, but");
    expect(problems[1]).toBe('KF-504 is "mismatch" without a reason');
  });

  it("refuses an empty answer", async () => {
    expect(await acceptanceProblems("", records)).toHaveLength(13);
  });

  it("reads verdicts in plain and bold text", () => {
    expect(verdictsIn("- **KF-1**: **needs a person** - no order\nKF-2: match\nSome other line")).toEqual([
      { id: "KF-1", verdict: "needs a person", reason: "no order" },
      { id: "KF-2", verdict: "match", reason: "" },
    ]);
  });
});
