import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMPANIES, loadCompany, parseCompany } from "../src/company-data.ts";
import { createTools } from "../src/tools.ts";
import { call, fakeModel, reply, run, text } from "./helpers.ts";

describe("tenant isolation", () => {
  it.each(COMPANIES)("a whole triage for %s opens only its own file", async (slug) => {
    const opened: string[] = [];
    const data = loadCompany(slug, (path) => {
      opened.push(path.pathname.split("/").at(-1)!);
      return readFileSync(path, "utf8");
    });
    const { callModel } = fakeModel([
      reply("tool_use", [
        call("1", "list_open_invoices", {}),
        call("2", "get_purchase_order", { po_id: "PO-1001" }),
        call("3", "get_purchase_order", { po_id: "PO-2001" }),
      ]),
      reply("end_turn", [text("done")]),
    ]);
    const { result } = await run(callModel, { tools: createTools(data) });
    expect(opened).toEqual([`${slug}.json`]);
    const own = slug === "karachi-foods";
    // The other company's purchase order is simply not there.
    expect(result.turns[0]!.tools.map((t) => t.failed)).toEqual([false, !own, own]);
    const sent = JSON.stringify(result.messages);
    expect(sent).not.toContain(own ? '\\"LT-' : '\\"KF-');
  });

  it("no tool takes a company or a user", () => {
    for (const tool of createTools(loadCompany("karachi-foods"))) {
      expect(Object.keys(tool.definition.input_schema.properties ?? {}).filter((k) => k !== "po_id")).toEqual([]);
      expect(tool.definition.input_schema["additionalProperties"]).toBe(false);
    }
  });

  it.each([undefined, "", "multan", "../data/lahore-traders", "Karachi-Foods"])("refuses the company %s", (value) => {
    expect(() => parseCompany(value)).toThrow("Name one company");
  });

  it("refuses a file that belongs to another company", () => {
    const lahore = readFileSync(new URL("../data/lahore-traders.json", import.meta.url), "utf8");
    expect(() => loadCompany("karachi-foods", () => lahore)).toThrow("belongs to lahore-traders");
  });
});

describe("the seed data", () => {
  const plants = {
    "karachi-foods": { price: ["KF-502", "KF-506"], short: ["KF-504"], twice: ["KF-509", "KF-511"], credit: ["KF-513"] },
    "lahore-traders": { price: ["LT-503"], short: ["LT-509"], twice: ["LT-505", "LT-508"], credit: ["LT-514"] },
  };

  it.each(COMPANIES)("%s has exactly the planted problems", (slug) => {
    const data = loadCompany(slug);
    const open = data.invoices.filter((i) => i.status === "open");
    expect([data.invoices.length, open.length]).toEqual([15, 13]);

    const invoices = open.filter((i) => i.form === "Invoice");
    const order = (id: string | null) => data.purchase_orders.find((po) => po.id === id)!;
    const receipt = (id: string | null) => data.goods_receipts.find((gr) => gr.po_id === id)!;
    expect({
      price: invoices.filter((i) => i.lines.some((l, n) => l.unit_price !== order(i.po_id).lines[n]!.unit_price)).map((i) => i.id),
      short: invoices.filter((i) => i.lines.some((l, n) => l.quantity > receipt(i.po_id).lines[n]!.quantity_received)).map((i) => i.id),
      twice: invoices.filter((i) => invoices.some((o) => o !== i && o.po_id === i.po_id)).map((i) => i.id),
      credit: open.filter((i) => i.form !== "Invoice").map((i) => i.id),
    }).toEqual(plants[slug]);
    for (const i of data.invoices) expect(i.total).toBe(i.lines.reduce((sum, l) => sum + l.quantity * l.unit_price, 0));
  });
});
