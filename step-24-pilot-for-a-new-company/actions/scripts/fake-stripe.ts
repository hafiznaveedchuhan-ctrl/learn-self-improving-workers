// A mock of the two parts of Stripe that the billing job uses. It keeps everything in memory. GET /all shows what it has.
import { createServer } from "node:http";

export function startStripe(port = 8794) {
  const events = new Map<string, Record<string, string>>();
  const credits = new Map<string, { id: string; customer: string; amount: number; metadata: { credit: string } }>();
  createServer(async (request, response) => {
    const answer = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const { pathname } = new URL(request.url!, "http://localhost");
    if (pathname === "/all") return answer(200, { events: [...events.values()], credits: [...credits.values()] });
    if (!/^Bearer sk_test_/.test(request.headers.authorization ?? "")) return answer(401, { error: { type: "invalid_request_error" } });
    const customer = /^\/v1\/customers\/(cus_\w+)\/balance_transactions$/.exec(pathname)?.[1];
    if (request.method === "GET" && customer) return answer(200, { data: [...credits.values()].filter((c) => c.customer === customer), has_more: false });
    let body = "";
    for await (const chunk of request) body += chunk;
    const form = Object.fromEntries(new URLSearchParams(body));
    if (pathname === "/v1/billing/meter_events") {
      if (!events.has(form.identifier!)) events.set(form.identifier!, form);
      return answer(200, { object: "billing.meter_event", identifier: form.identifier, livemode: false });
    }
    if (!customer) return answer(404, { error: { type: "invalid_request_error" } });
    const key = String(request.headers["idempotency-key"]);
    if (!credits.has(key)) credits.set(key, { id: `cbtxn_mock_${credits.size + 1}`, customer, amount: Number(form.amount), metadata: { credit: form["metadata[credit]"]! } });
    answer(200, { ...credits.get(key)!, livemode: false });
  }).listen(port, "localhost");
}
