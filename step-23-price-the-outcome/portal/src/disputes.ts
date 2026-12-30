import { askDispute, billingBetween, openDisputes, type Billing } from "./actions.ts";
import type { Who } from "./auth.ts";
import { DISPUTE_DAYS } from "./config.ts";
import { forSampler } from "./db.ts";

// A manager says that a closed invoice was not right. The action layer keeps the dispute and gives the credit. Here it gets
// a place in the queue of Stockroom's reviewers. The two are in two places, so the clock does the second half again when it failed.

/**
 * Puts each open dispute of this company in the review queue, once: the item has the dispute's own id. When the weekly sample
 * has the invoice in the queue already, that review decides the dispute, so nobody has to look twice.
 */
export async function queueDisputes(orgId: string): Promise<void> {
  const open = await openDisputes(orgId);
  if (open.length === 0) return;
  await forSampler(orgId, (q) =>
    q(
      `INSERT INTO review_queue(id,document,action,run,closed_at,random,risks)
       SELECT d.dispute,d.invoice,d.action,d.run,d.closed_at,false,'{disputed}' FROM jsonb_to_recordset($1::jsonb) AS d(dispute uuid,invoice text,action uuid,run text,closed_at timestamptz)
       WHERE NOT EXISTS(SELECT FROM review_queue i WHERE i.document=d.invoice AND i.status='queued') ON CONFLICT DO NOTHING`,
      [JSON.stringify(open)],
    ),
  );
}

/** False when there is nothing to dispute: not closed, too long ago, or disputed before. */
export async function dispute(who: Who, invoice: string, because: string): Promise<boolean> {
  if (!(await askDispute(who, invoice, because))) return false;
  // The dispute is safe now. When this fails, the clock does it.
  await queueDisputes(who.orgId).catch((error: unknown) => console.error(JSON.stringify({ dispute: "not queued", tenant: who.orgId, error: error instanceof Error ? error.name : "unknown" })));
  return true;
}

/** What this company can dispute now, and what became of its disputes in that time. */
export const disputesOf = (who: Who): Promise<Billing> => {
  const now = Date.now();
  return billingBetween(who, new Date(now - DISPUTE_DAYS * 86_400_000), new Date(now + 60_000));
};
