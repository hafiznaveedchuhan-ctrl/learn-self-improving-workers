import { env } from "cloudflare:workers";
import { TrialResult } from "../../shared/src/regression.ts";
import { hasKey, jsonOf, machineProblem as problem } from "./machine-key.ts";
import { openOrders, takeResult } from "./promotions.ts";

// The door of the regression runner in evals/. It has a key of its own, which fetches orders and hands over numbers. It names
// no company: the lesson's id leads to one here.

const MOST_CHARACTERS = 500_000;

export async function onRegression(request: Request, path: string): Promise<Response> {
  if (!(await hasKey(request, env.REGRESSION_KEY))) return problem(401, "This key is not the regression runner's.");
  if (request.method === "GET" && path === "/regression/orders") return Response.json({ orders: await openOrders() }, { headers: { "cache-control": "no-store" } });
  if (request.method !== "POST" || path !== "/regression/results") return problem(404, "Not found.");
  const sent = await jsonOf(request, MOST_CHARACTERS);
  if ("refused" in sent) return sent.refused;
  const parsed = TrialResult.safeParse(sent.body);
  if (!parsed.success) return problem(400, "This is not the form of a result.");
  const said = await takeResult(parsed.data);
  return said ? Response.json(said) : problem(409, "No lesson waits for this result. Its memory or its policies may have changed. Fetch the orders again.");
}
