import { env } from "cloudflare:workers";
import { TrialResult } from "../../shared/src/regression.ts";
import { openOrders, takeResult } from "./promotions.ts";

// The door of the regression runner in evals/. It has a key of its own, which fetches orders and hands over numbers. It names
// no company: the lesson's id leads to one here.

const MOST_CHARACTERS = 500_000;
const problem = (status: number, error: string) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

async function isRunner(request: Request): Promise<boolean> {
  const digest = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  // Hashes have one length, so the comparison tells nothing about the key.
  return env.REGRESSION_KEY?.length >= 32 && crypto.subtle.timingSafeEqual(await digest(request.headers.get("authorization") ?? ""), await digest(`Bearer ${env.REGRESSION_KEY}`));
}

export async function onRegression(request: Request, path: string): Promise<Response> {
  if (!(await isRunner(request))) return problem(401, "This key is not the regression runner's.");
  if (request.method === "GET" && path === "/regression/orders") return Response.json({ orders: await openOrders() }, { headers: { "cache-control": "no-store" } });
  if (request.method !== "POST" || path !== "/regression/results") return problem(404, "Not found.");
  const text = await request.text();
  if (text.length > MOST_CHARACTERS) return problem(413, "This result is too long.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return problem(400, "Send JSON.");
  }
  const parsed = TrialResult.safeParse(body);
  if (!parsed.success) return problem(400, "This is not the form of a result.");
  const said = await takeResult(parsed.data);
  return said ? Response.json(said) : problem(409, "No lesson waits for this result. Its memory or its policies may have changed. Fetch the orders again.");
}
