// A mock of a company's accounting system. It knows each key once, as a real one must, and keeps everything in memory.
// "npm run dev" starts it. GET /entries shows what it has booked.
import { createServer } from "node:http";

/** What accounting has booked, for the check of a drill. */
export const bookedEntries = async (port = 8792) => (await (await fetch(`http://localhost:${port}/entries`)).json()) as { confirmation: string; company: string; entry: { document: string } }[];

export function startAccounting(token: string, port = 8792) {
  const entries = new Map<string, { confirmation: string; company: string; entry: unknown }>();
  createServer(async (request, response) => {
    const answer = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.method === "GET") return answer(200, [...entries.values()]);
    if (request.headers.authorization !== `Bearer ${token}`) return answer(401, { error: "wrong key" });
    let body = "";
    for await (const chunk of request) body += chunk;
    const key = String(request.headers["idempotency-key"] ?? "");
    if (!key) return answer(400, { error: "no idempotency key" });
    if (!entries.has(key)) entries.set(key, { confirmation: `ACC-${String(entries.size + 1).padStart(5, "0")}`, company: String(request.headers["stockroom-company"]), entry: JSON.parse(body) });
    answer(200, { confirmation: entries.get(key)!.confirmation });
  }).listen(port, "localhost");
}
