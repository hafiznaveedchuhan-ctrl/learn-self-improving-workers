import { env } from "cloudflare:workers";
import { Marks, type ToJudge } from "../../shared/src/review.ts";
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { forClock, forSampler } from "./db.ts";
import { hasKey, jsonOf, machineProblem } from "./machine-key.ts";
import { linesAbout } from "./payments.ts";

// The door of the judge in evals/. It fetches the messages that a reviewer has graded, and hands over its own marks. It hears
// no company's name and not what the reviewer said, so it can't agree on purpose.

const MOST = 50;
const money = (n: number) => n.toLocaleString("en-US");
const factsOf = ({ document, order_id, order_lines, receipt_lines, billed }: DocumentResult) =>
  [
    `Purchase order ${order_id ?? "(none)"}: ${order_lines.map((l) => `${l.quantity} x ${l.sku} at PKR ${money(l.unit_price)}`).join(", ") || "no lines"}`,
    `Deliveries: ${receipt_lines.map((l) => `${l.receipt_id} with ${l.quantity_received} x ${l.sku}`).join(", ") || "none"}`,
    `Invoice ${document}, total PKR ${money(billed)}`,
  ].join("\n");

async function toJudge(): Promise<ToJudge[]> {
  const open = await forClock((q) => q<{ id: string; org_id: string; document: string }>("SELECT id,org_id,document FROM reviews WHERE clear IS NOT NULL AND judge_clear IS NULL ORDER BY at LIMIT $1", [MOST]));
  const found: ToJudge[] = [];
  for (const { id, org_id: orgId, document } of open) {
    const result = await forSampler(orgId, async (q) => {
      const [item] = await q<{ run: string }>("SELECT run FROM review_queue WHERE id=$1 AND org_id=$2", [id, orgId]);
      const lines = await linesAbout(q, orgId, document);
      return (lines.find((l) => l.payment_run === item?.run) ?? lines[0])?.result;
    });
    if (result) found.push({ id, document, facts: factsOf(result), message: result.message });
  }
  return found;
}

/** A stand-in's marks say nothing about a model, so only the portal on this computer takes them. */
async function takeMarks({ judge, stand_in, marks }: Marks): Promise<number> {
  const by = stand_in ? `stand-in: ${judge}` : judge;
  let kept = 0;
  for (const { id, clear } of marks) {
    const [review] = await forClock((q) => q<{ org_id: string }>("SELECT org_id FROM reviews WHERE id=$1 AND clear IS NOT NULL AND judge_clear IS NULL", [id]));
    if (review) kept += (await forSampler(review.org_id, (q) => q("UPDATE reviews SET judge_clear=$2,judged_by=$3 WHERE id=$1 AND judge_clear IS NULL RETURNING id", [id, clear, by]))).length;
  }
  return kept;
}

export async function onJudge(request: Request, path: string): Promise<Response> {
  if (!(await hasKey(request, env.JUDGE_KEY))) return machineProblem(401, "This key is not the judge's.");
  if (request.method === "GET" && path === "/judge/reviews") return Response.json({ reviews: await toJudge() }, { headers: { "cache-control": "no-store" } });
  if (request.method !== "POST" || path !== "/judge/marks") return machineProblem(404, "Not found.");
  const sent = await jsonOf(request, 50_000);
  if ("refused" in sent) return sent.refused;
  const parsed = Marks.safeParse(sent.body);
  if (!parsed.success) return machineProblem(400, "This is not the form of the marks.");
  if (parsed.data.stand_in && !env.PORTAL_URL.startsWith("http://localhost:")) return machineProblem(403, "A stand-in's marks count only at the portal on this computer.");
  return Response.json({ kept: await takeMarks(parsed.data) });
}
