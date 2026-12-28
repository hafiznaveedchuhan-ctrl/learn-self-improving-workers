// Runs the host with a stand-in for the model: rules in code, no key, no cost. For trying the whole
// system on this computer. Its runs say "stand-in, not a model", and they prove nothing about a model.
//   npm run dev:fake                    a careful stand-in
//   npm run dev:fake -- --forgetful     it leaves out one document until the outer loop tells it
import { createServer } from "node:http";
import { z } from "zod";
import { whyNotMatch } from "../src/match.ts";
import { Invoice, Order, Receipt } from "../src/records.ts";

const PORT = 8790;
const forgetful = process.argv.includes("--forgetful");
interface Message {
  role: string;
  content: string | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}
const Page = z.object({ invoices: z.array(Invoice) });
const Receipts = z.object({ receipts: z.array(Receipt) });

function reply(messages: Message[]): { text: string } | { calls: [string, object][] } {
  const calls = messages.flatMap((m) => m.tool_calls ?? []);
  /** The good results of one tool, each with the input that asked for it. */
  const results = (name: string) =>
    calls.filter((c) => c.function.name === name).flatMap((c) => {
      const content = messages.find((m) => m.tool_call_id === c.id)?.content ?? "ERROR";
      return content.startsWith("ERROR") ? [] : [{ input: JSON.parse(c.function.arguments) as Record<string, string>, data: JSON.parse(content) as unknown }];
    });
  const asked = (name: string) => calls.some((c) => c.function.name === name);
  if (!asked("list_open_invoices")) return { calls: [["list_open_invoices", {}]] };
  const open = results("list_open_invoices").flatMap((r) => Page.parse(r.data).invoices);
  const orders = [...new Set(open.flatMap((i) => i.po_id ?? []))];
  if (!asked("get_purchase_order")) return { calls: orders.flatMap((po_id): [string, object][] => [["get_purchase_order", { po_id }], ["get_goods_receipt", { po_id }]]) };

  const why = (invoice: Invoice): string | undefined => {
    const order = results("get_purchase_order").find((r) => r.input.po_id === invoice.po_id);
    const receipts = results("get_goods_receipt").find((r) => r.input.po_id === invoice.po_id);
    return order && receipts ? whyNotMatch(invoice, Order.parse(order.data), Receipts.parse(receipts.data).receipts, open) : "its order or receipt is not in the records";
  };
  const matches = open.filter((i) => !why(i));
  if (!asked("propose_ready_to_pay") && matches.length > 0) return { calls: matches.map((i) => ["propose_ready_to_pay", { invoice_id: i.id, reason: "Order, receipt and invoice are equal." }]) };
  const corrected = messages.some((m) => m.role === "user" && m.content?.startsWith("A check by code did not accept"));
  const listed = forgetful && !corrected ? open.slice(1) : open;
  return { text: listed.map((i) => `${i.id}: ${why(i) ? `needs a person - ${why(i)}` : "match"}`).join("\n") };
}

let calls = 0;
createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const said = reply((JSON.parse(body) as { messages: Message[] }).messages);
  const n = ++calls;
  const message = "text" in said ? { content: said.text } : { content: null, tool_calls: said.calls.map(([name, input], i) => ({ id: `call_${n}_${i}`, function: { name, arguments: JSON.stringify(input) } })) };
  response.writeHead(200, { "content-type": "application/json", "x-request-id": `stand-in-${n}` });
  response.end(JSON.stringify({ id: `stand-in-${n}`, choices: [{ finish_reason: "text" in said ? "stop" : "tool_calls", message }], usage: { prompt_tokens: 0, completion_tokens: 0 } }));
}).listen(PORT, "localhost");

process.env.FAKE_MODEL_URL = `http://localhost:${PORT}`;
process.env.GROQ_API_KEY = "no-key-is-needed-for-the-stand-in";
await import("./dev.ts");
