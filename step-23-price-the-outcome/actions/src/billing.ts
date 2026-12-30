import { z } from "zod";
import { alone } from "./alone.ts";
import { record } from "./cases.ts";
import { NotAllowed } from "./lifecycle.ts";
import { billOf, PRICE } from "./price.ts";
import type { Stripe } from "./stripe.ts";
import type { Actor, Deps, Query } from "./types.ts";

// What a company pays for. An outcome comes from accounting's confirmation and from nothing else, each one is told to Stripe
// once, and what Stockroom got wrong is given back once. PRICING.md has the rules in words.

/** Stripe knows a key for at least a day. Within this time a lost answer is asked for again, and after it a person looks. */
export const KEY_HOURS = 20;
/** Stripe takes no event that is older than 35 days. A day is left for a slow clock. */
export const OLDEST_DAYS = 34;
/** Stripe closes a month's invoice an hour after the month has ended. What it hears later is on no invoice, so it is not sent. */
export const MONTH_CLOSES_MINUTES = 55;
/** One after the other, a large company's month would take longer than a clock's run may. Stripe's test mode takes 25 calls a second. */
const AT_ONCE = 5;
/** How long after its confirmation a closed invoice can be disputed. Claude's working default, not yet decided by me. */
export const DISPUTE_DAYS = 60;

const invoice = z.string().min(1).max(40);
export const Dispute = z.strictObject({ invoice, because: z.string().trim().min(1).max(300) });
export const Between = z.strictObject({ since: z.iso.datetime(), until: z.iso.datetime() });

const TAKEN_BACK = "EXISTS(SELECT FROM actions w WHERE w.corrects=o.action AND w.status IN ('done','confirmed'))";

/** Writes one outcome for each payment that accounting has confirmed, and gives back what was taken back since. Again, it changes nothing. */
export async function noteOutcomes(q: Query, orgId: string): Promise<void> {
  await q(
    `INSERT INTO outcomes(action,invoice,key,confirmed_at,price_cents)
     SELECT o.action,a.document,'lsiw-step-23-'||o.action,o.confirmed_at,$1 FROM outbox o JOIN actions a ON a.id=o.action
     WHERE a.org_id=$2 AND a.kind='mark_ready_to_pay' AND a.status='confirmed' AND o.confirmed_at IS NOT NULL AND NOT ${TAKEN_BACK} ON CONFLICT DO NOTHING`,
    [PRICE.perInvoiceCents, orgId],
  );
  await q(`UPDATE outcomes o SET void_at=now() WHERE sent_at IS NULL AND void_at IS NULL AND ${TAKEN_BACK}`);
  await q(`INSERT INTO credits(id,invoice,why,cents) SELECT gen_random_uuid(),o.invoice,'taken_back',o.price_cents FROM outcomes o WHERE o.metered_at IS NOT NULL AND ${TAKEN_BACK} ON CONFLICT DO NOTHING`);
}

interface Due extends Record<string, unknown> {
  action: string;
  key: string;
  confirmed_at: Date;
}
async function meterAll(deps: Deps, orgId: string, customer: string, stripe: Stripe): Promise<number> {
  await deps.transact({ orgId }, async (q) => {
    await q("UPDATE outcomes SET stuck='Stripe never answered, and it may have forgotten the key by now' WHERE metered_at IS NULL AND void_at IS NULL AND stuck='' AND sent_at<now()-make_interval(hours=>$1)", [KEY_HOURS]);
    await q("UPDATE outcomes SET stuck='too old for Stripe' WHERE sent_at IS NULL AND void_at IS NULL AND stuck='' AND confirmed_at<now()-make_interval(days=>$1)", [OLDEST_DAYS]);
    await q("UPDATE outcomes SET stuck='its month is billed already' WHERE sent_at IS NULL AND void_at IS NULL AND stuck='' AND now()>(date_trunc('month',confirmed_at AT TIME ZONE 'UTC')+interval '1 month') AT TIME ZONE 'UTC'+make_interval(mins=>$1)", [MONTH_CLOSES_MINUTES]);
  });
  const [stuck] = await deps.transact({ orgId }, (q) => q<{ n: number }>("SELECT count(*)::int AS n FROM outcomes WHERE stuck<>'' AND metered_at IS NULL"));
  // Said again every night until a person has settled it: RUNBOOK.md, "A bill that is stuck".
  if (stuck!.n > 0) console.error(JSON.stringify({ billing: "stuck", tenant: orgId, invoices: stuck!.n }));
  const due = await deps.transact({ orgId }, (q) => q<Due>("SELECT action,key,confirmed_at FROM outcomes WHERE metered_at IS NULL AND void_at IS NULL AND stuck='' ORDER BY confirmed_at LIMIT 5000"));
  const tell = async ({ action, key, confirmed_at: at }: Due): Promise<boolean> => {
    // Written down before the call, so that a crash after it leaves a trace. A payment that was taken back meanwhile stays out.
    const [mine] = await deps.transact({ orgId }, (q) => q(`UPDATE outcomes o SET sent_at=coalesce(sent_at,now()) WHERE action=$1 AND metered_at IS NULL AND void_at IS NULL AND (sent_at IS NOT NULL OR NOT ${TAKEN_BACK}) RETURNING action`, [action]));
    if (!mine) return false;
    await stripe.meter({ key, customer, at });
    await deps.transact({ orgId }, (q) => q("UPDATE outcomes SET metered_at=now() WHERE action=$1 AND metered_at IS NULL", [action]));
    return true;
  };
  let told = 0;
  for (let i = 0; i < due.length; i += AT_ONCE) {
    // Every call of a group ends before a failed one stops the job, so nothing is still on its way when the next company begins.
    const group = await Promise.allSettled(due.slice(i, i + AT_ONCE).map(tell));
    for (const said of group) if (said.status === "rejected") throw said.reason;
    told += group.filter((said) => said.status === "fulfilled" && said.value).length;
  }
  return told;
}
async function creditAll(deps: Deps, orgId: string, customer: string, stripe: Stripe): Promise<number> {
  // Nothing is given back for an invoice that was never billed.
  const due = await deps.transact({ orgId }, (q) => q<{ id: string; invoice: string; cents: number; tried: boolean }>("SELECT c.id,c.invoice,c.cents,c.sent_at IS NOT NULL AS tried FROM credits c JOIN outcomes o ON o.invoice=c.invoice WHERE c.issued_at IS NULL AND o.metered_at IS NOT NULL ORDER BY c.at LIMIT 1000"));
  for (const { id, invoice: about, cents, tried } of due) {
    await deps.transact({ orgId }, (q) => q("UPDATE credits SET sent_at=coalesce(sent_at,now()) WHERE id=$1 AND issued_at IS NULL", [id]));
    // Stripe can list credits, so after a lost answer we look first. No old key is trusted.
    const known = tried ? await stripe.creditOf(customer, id) : undefined;
    const stripeId = known ?? (await stripe.credit({ id, customer, cents, currency: PRICE.currency, words: `Credit for invoice ${about}` }));
    await deps.transact({ orgId }, (q) => q("UPDATE credits SET stripe_id=$2,issued_at=now() WHERE id=$1 AND issued_at IS NULL", [id, stripeId]));
  }
  return due.length;
}

/** The daily job for one company. Safe to run again at any time. */
export async function billCompany(deps: Deps, orgId: string, stripe: Stripe): Promise<{ metered: number; credited: number }> {
  await deps.transact({ orgId }, (q) => noteOutcomes(q, orgId));
  const [account] = await deps.transact({ orgId }, (q) => q<{ customer: string }>("SELECT customer FROM billing_accounts WHERE org_id=$1", [orgId]));
  if (!account) return { metered: 0, credited: 0 };
  const metered = await meterAll(deps, orgId, account.customer, stripe);
  return { metered, credited: await creditAll(deps, orgId, account.customer, stripe) };
}
export async function billAll(deps: Deps, stripe: Stripe): Promise<void> {
  const companies = await deps.transact({ scope: "clock" }, (q) => q<{ org_id: string }>("SELECT org_id FROM billing_accounts ORDER BY org_id"));
  for (const { org_id } of companies) await alone("bill", org_id, () => billCompany(deps, org_id, stripe));
}

export interface Disputed {
  dispute: string;
  action: string;
  run: string;
  closed_at: Date;
}
/** A manager says that a closed invoice was not right. The review desk decides. Undefined when there is nothing to dispute, or it was disputed before. */
export async function openDispute(deps: Deps, who: Actor, { invoice: about, because }: z.infer<typeof Dispute>): Promise<Disputed | undefined> {
  if (!(await deps.mayAct(who, "manager"))) throw new NotAllowed("Only a manager of the company disputes an invoice.");
  return deps.transact({ ...who, scope: "approvals" }, async (q) => {
    await noteOutcomes(q, who.orgId);
    const [closed] = await q<{ action: string; run: string; closed_at: Date }>("SELECT o.action,a.run,o.confirmed_at AS closed_at FROM outcomes o JOIN actions a ON a.id=o.action WHERE o.invoice=$1 AND o.void_at IS NULL AND o.confirmed_at>now()-make_interval(days=>$2)", [about, DISPUTE_DAYS]);
    if (!closed) return undefined;
    const id = crypto.randomUUID();
    const [added] = await q("INSERT INTO disputes(id,invoice,because) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id", [id, about, because]);
    if (!added) return undefined;
    await record(q, [{ document: about, step: "disputed", actor: who.userId, run: `dispute:${id}`, detail: { because }, key: `disputed:${id}` }]);
    return { dispute: id, ...closed };
  });
}
/** The disputes of this company that nobody has decided, for the review queue. */
export const openDisputes = (q: Query) =>
  q<Disputed & { invoice: string } & Record<string, unknown>>("SELECT d.id AS dispute,d.invoice,o.action,a.run,o.confirmed_at AS closed_at FROM disputes d JOIN outcomes o ON o.invoice=d.invoice JOIN actions a ON a.id=o.action WHERE d.status='open' ORDER BY d.opened_at LIMIT 1000");

/**
 * A reviewer's finding decides the open dispute about this invoice. Call it in the transaction that writes the finding. Only a
 * reviewer who opened the case after the dispute has read its reason, so an earlier look leaves the dispute open.
 */
export async function decideDispute(q: Query, who: Actor, about: string, run: string, wrong: boolean, because: string): Promise<void> {
  const [decided] = await q<{ id: string }>("UPDATE disputes SET status=$2,decided_by=$3,answer=$4,decided_at=now() WHERE invoice=$1 AND status='open' AND EXISTS(SELECT FROM case_events e WHERE e.step='opened' AND e.document=$1 AND e.actor=$3 AND e.run=$5 AND e.at>disputes.opened_at) RETURNING id", [about, wrong ? "credited" : "kept", who.userId, because, run]);
  if (!decided) return;
  if (wrong) await q("INSERT INTO credits(id,invoice,why,dispute,cents) SELECT gen_random_uuid(),invoice,'dispute',$2,price_cents FROM outcomes WHERE invoice=$1 ON CONFLICT DO NOTHING", [about, decided.id]);
  await record(q, [{ document: about, step: "dispute_decided", actor: who.userId, run: `dispute:${decided.id}`, detail: { outcome: wrong ? "credited" : "kept", because }, key: `dispute_decided:${decided.id}` }]);
}

/** For the company's own page and report: what was closed in this time, what was disputed and given back, and the bill so far. */
export async function billingBetween(q: Query, orgId: string, { since, until }: z.infer<typeof Between>) {
  await noteOutcomes(q, orgId);
  const closed = await q<{ invoice: string; confirmed_at: Date; metered: boolean; void: boolean; stuck: string }>("SELECT invoice,confirmed_at,metered_at IS NOT NULL AS metered,void_at IS NOT NULL AS void,stuck FROM outcomes WHERE confirmed_at>=$1 AND confirmed_at<$2 ORDER BY confirmed_at,invoice LIMIT 5000", [since, until]);
  const disputes = await q("SELECT invoice,because,status,answer,opened_at,decided_at FROM disputes WHERE opened_at>=$1 AND opened_at<$2 OR status='open' ORDER BY opened_at", [since, until]);
  // A credit for an invoice that was never billed gives nothing back, so it is not shown as money.
  const credits = await q<{ cents: number }>("SELECT c.invoice,c.why,c.cents,c.at,c.issued_at IS NOT NULL AS issued FROM credits c JOIN outcomes o ON o.invoice=c.invoice WHERE c.at>=$1 AND c.at<$2 AND o.void_at IS NULL ORDER BY c.at", [since, until]);
  // What the last word about a document was, and only when it was a hold: a match or a confirmation after it ends it.
  const held = await q("SELECT document,coalesce(detail->>'code','') AS code,coalesce(detail->>'message','') AS why,at FROM (SELECT DISTINCT ON (document) document,step,detail,at FROM case_events WHERE step IN ('matched','held','confirmed') AND at<$2 ORDER BY document,seq DESC) AS last WHERE step='held' AND at>=$1 ORDER BY document LIMIT 5000", [since, until]);
  const billable = closed.filter((c) => !c.void).length;
  return { closed, held, disputes, credits, billable, bill_cents: billOf(billable), credit_cents: credits.reduce((sum, c) => sum + c.cents, 0), target_margin: PRICE.targetMargin };
}
