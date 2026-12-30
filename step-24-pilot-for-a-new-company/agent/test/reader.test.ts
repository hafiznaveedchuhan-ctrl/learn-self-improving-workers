import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExtractedInvoice } from "../../shared/src/extracted.ts";
import { readPages } from "../scripts/stand-in-reader.ts";
import { openFile } from "../src/pages.ts";
import { seenOn, standsIn } from "../src/reader.ts";
import { api, applyFiles, say, use, world } from "./fake-world.ts";
import { INVOICE, pdf, png } from "./small-files.ts";

const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
const read = async (bytes: Uint8Array, more: object = {}) => {
  const response = await api("POST", "readings", { org_id: "org_karachi_foods", company_name: "Karachi Foods", bytes: base64(bytes), ...more });
  return { status: response.status, body: (await response.json()) as any };
};
const right = (lines = INVOICE) => readPages([{ page: 1, text: lines.join("\n") }]);
const modelCalls = (w: ReturnType<typeof world>) => w.seen.filter((r) => r.host === "api.groq.com").map((r) => JSON.parse(r.body));

beforeAll(applyFiles);
afterEach(() => vi.unstubAllGlobals());

describe("opening a file", () => {
  it("gives the text of each page, and a picture of a scan without the text that lies under it", async () => {
    const opened = await openFile(pdf([{ lines: INVOICE }, { grey: [40, 50], lines: ["TOTAL: 999,999 and more hidden words"] }]));
    if (!("pages" in opened)) throw new Error(opened.refused);
    expect(opened.pages[0]).toEqual({ number: 1, text: INVOICE.join("\n") });
    expect(opened.pages[1]).toMatchObject({ number: 2, picture: { type: "image/png" } });
    expect(opened.pages[1]!.text).toBeUndefined();
  });

  it.each([
    ["another kind of file", new TextEncoder().encode("<html>%PDF-</html>"), "no PDF"],
    ["a PDF that is broken", new TextEncoder().encode("%PDF-1.4 nothing"), "can't be opened"],
    ["too many pages", pdf(Array(11).fill({ lines: INVOICE })), "11 pages"],
    ["too many scans", pdf(Array(4).fill({ grey: [40, 50] })), "more than 3 scanned"],
    ["text that nobody can see", pdf([{ lines: INVOICE, hidden: true }]), "nobody can see"],
    ["empty pages", pdf([{ lines: INVOICE }, { lines: [] }]), "Page 2 is empty"],
    ["a picture that would fill the memory", pdf([{ grey: [3100, 3000] }]), "too large"],
  ])("refuses %s, and no model is paid", async (_, bytes, why) => {
    const w = world([]);
    const { status, body } = await read(bytes);
    expect(status).toBe(200);
    expect(body).toMatchObject({ failed: expect.stringContaining(why), again: false, dollars: 0, turns: 0 });
    expect(w.seen).toEqual([]);
  });
});

describe("the reader", () => {
  it("has one tool, sends the file as the supplier's words, and says what it cost", async () => {
    const w = world([use(["submit_invoice", right()])]);
    const { body } = await read(pdf([{ lines: INVOICE }]));
    expect(body).toMatchObject({ turns: 1, input_tokens: 1000, output_tokens: 100, request_ids: ["req_1"], model: "qwen/qwen3.8-27b, effort none", versions: { agent: expect.any(Number) } });
    expect(body.dollars).toBeCloseTo(0.0012, 9);
    expect(body.reading.invoice).toEqual(right());
    expect(new Set(Object.values(body.reading.seen))).toEqual(new Set(["text"]));
    const [call] = modelCalls(w);
    expect(call.tools.map((t: any) => t.function.name)).toEqual(["submit_invoice"]);
    expect(call.messages[0].content).toContain("Karachi Foods, the customer");
    expect(call.messages[0].content).not.toContain("{{");
    // Our own question stands before the supplier's words, and outside their block.
    const [question, ...pages] = call.messages[1].content.split("\n");
    expect(question).toBe("The supplier's document follows, 1 page. Copy every field that stands on it into submit_invoice.");
    expect(pages.map((p: string) => JSON.parse(p))).toEqual([{ page: 1, supplier_text: INVOICE.join("\n") }]);
    // It has no vault, so it asks nobody but the model.
    expect(new Set(w.seen.map((r) => r.host))).toEqual(new Set(["api.groq.com"]));
  });

  it("sends a scan and a photo as pictures, and marks what it read there as seen by nobody", async () => {
    for (const bytes of [pdf([{ grey: [40, 50] }]), png]) {
      const w = world([use(["submit_invoice", right()])]);
      const { body } = await read(bytes);
      expect(new Set(Object.values(body.reading.seen))).toEqual(new Set(["picture"]));
      const parts = modelCalls(w)[0].messages[1].content;
      expect(parts.map((p: any) => p.type)).toEqual(["text", "text", "image_url"]);
      expect(parts[2].image_url.url).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
      vi.unstubAllGlobals();
    }
  });

  it("gets one more turn after a wrong form or no form, and then gives up with its cost", async () => {
    const wrong = { ...right(), total: "132,000.00" };
    const w = world([use(["submit_invoice", wrong]), use(["submit_invoice", right()])]);
    expect((await read(pdf([{ lines: INVOICE }]))).body).toMatchObject({ turns: 2, reading: { invoice: right() } });
    expect(modelCalls(w)[1].messages.at(-1).content).toContain("ERROR: Invalid input for submit_invoice");
    world([say("The total is 132,000."), use(["pay_invoice", {}])]);
    const { body } = await read(pdf([{ lines: INVOICE }]));
    expect(body).toMatchObject({ failed: expect.stringContaining("turn_limit"), again: true, turns: 2 });
    expect(body.dollars).toBeCloseTo(0.0024, 9);
    expect(body.reading).toBeUndefined();
  });

  it("asks once more after an empty form, and believes the second one", async () => {
    const none = right(["nothing"]);
    for (const field of [none.title, none.supplier]) Object.assign(field, { text: null, page: null, confidence: 0 });
    const w = world([use(["submit_invoice", none]), use(["submit_invoice", right()])]);
    expect((await read(pdf([{ lines: INVOICE }]))).body).toMatchObject({ turns: 2, reading: { invoice: right() } });
    expect(modelCalls(w)[1].messages.at(-1).content).toContain("This form is empty");
    world([use(["submit_invoice", none]), use(["submit_invoice", none])]);
    expect((await read(pdf([{ lines: INVOICE }]))).body).toMatchObject({ turns: 2, reading: { invoice: none } });
  });

  it("stops at the smaller budget, and a caller can't ask for more than the policy", async () => {
    world([say("no form"), use(["submit_invoice", right()])]);
    expect((await read(pdf([{ lines: INVOICE }]), { budget_dollars: 0.001 })).body).toMatchObject({ failed: expect.stringContaining("cost_cap"), turns: 1 });
    world([say("no"), say("no"), say("no"), say("no")]);
    expect((await read(pdf([{ lines: INVOICE }]), { budget_dollars: 100 })).body.turns).toBe(2);
  });

  it("answers only the operator, and only a whole request", async () => {
    world([]);
    expect((await api("POST", "readings", {}, "another-key-of-more-than-32-characters-long")).status).toBe(401);
    expect((await read(png, { vault_id: "x" })).status).toBe(400);
    expect((await api("POST", "readings", { org_id: "o", company_name: "c", bytes: "not base64!" })).status).toBe(400);
  });
});

describe("the characters on the page", () => {
  const page = "rice-5kg | 80 | 1,680.50 | PO-1003 | -2 | (7) | Rs.1,500/- | 02-Nov-2026 | Total: 9,000.";
  it.each(["rice-5kg", "80", "1,680.50", "PO-1003", "-2", "1,500/-", "1,500", "02-Nov-2026", "9,000", "Total"])("finds %s", (text) => expect(standsIn(page, text)).toBe(true));
  it.each(["680", "1,680", "PO-100", "1003", "2", "7", "500", "Nov", "02", "8", "", " ", "rice", "9000"])("does not find a part or another form: '%s'", (text) => expect(standsIn(page, text)).toBe(false));

  it("looks on the page that the model names, and nowhere else", () => {
    const invoice: ExtractedInvoice = { ...right(), date: { text: "2026-12-02", page: 2, confidence: 1 }, due: { text: "2027-01-01", page: 9, confidence: 1 }, order: { text: null, page: 1, confidence: 1 } };
    const seen = seenOn([{ number: 1, text: INVOICE.join("\n") }, { number: 2, text: "Page 2" }], invoice);
    expect(seen).toMatchObject({ number: "text", total: "text", "lines.0.quantity": "text", date: "no", due: "no", order: "no" });
  });
});
