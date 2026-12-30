import { z } from "zod";
import { ERROR_WORDS, Finding } from "../../shared/src/review.ts";
import { decideDispute } from "./billing.ts";
import { caseOf, record } from "./cases.ts";
import { NotAllowed, request } from "./lifecycle.ts";
import { CORRECTIONS, type Actor, type Deps, type Query, type Said, type Wanted } from "./types.ts";

// The review desk's side of the action layer. A reviewer is Stockroom's own person and no member of the company, so
// two things are different for them: nothing is shown before the look is written to the case, and the only action
// that they can ask for is the correction that their own finding names. A manager of the company still answers it.

const document = z.string().min(1).max(40);
export const Opening = z.strictObject({ item: z.uuid(), document, what: z.enum(["case", "original"]) });
export const Found = z.strictObject({
  item: z.uuid(),
  document,
  finding: Finding,
  /** Other documents that the finding is about, such as the credit that was missed. */
  also: z.array(document).max(20),
  /** The actions about this document that have to be taken back. */
  corrects: z.array(z.uuid()).max(20),
});

/** The payments that accounting confirmed in this time: the closed invoices. One that was taken back is not closed any more. `earlier` counts the ones of the same supplier before it. */
export const closedBetween = (q: Query, since: string, until: string) =>
  q(
    `SELECT a.id AS action,a.run,a.document,a.supplier,a.amount_paisa::float8 AS paisa,o.confirmed_at AS closed_at,
      (SELECT count(*)::int FROM actions e JOIN outbox x ON x.org_id=e.org_id AND x.action=e.id WHERE e.kind=a.kind AND e.supplier=a.supplier AND x.confirmed_at<o.confirmed_at) AS earlier,
      (SELECT coalesce(json_agg(c.document ORDER BY c.document),'[]') FROM actions c WHERE c.kind='apply_supplier_credit' AND c.for_invoice=a.document) AS credits
     FROM actions a JOIN outbox o ON o.org_id=a.org_id AND o.action=a.id
     WHERE a.kind='mark_ready_to_pay' AND a.status='confirmed' AND o.confirmed_at>=$1 AND o.confirmed_at<$2
      AND NOT EXISTS(SELECT FROM actions w WHERE w.corrects=a.id AND w.status IN ('done','confirmed')) ORDER BY o.confirmed_at,a.document LIMIT 5000`,
    [since, until],
  );

const mustReview = async (deps: Deps, who: Actor) => {
  if (!(await deps.mayAct(who, "reviewer"))) throw new NotAllowed("Only a reviewer of Stockroom opens a case for review.");
};

/** The case and its actions. The look is written down in the same transaction, so nobody gets the one without the other. */
export async function openForReview(deps: Deps, who: Actor, { item, document: about, what }: z.infer<typeof Opening>) {
  await mustReview(deps, who);
  return deps.transact({ ...who }, async (q) => {
    await record(q, [{ document: about, step: "opened", actor: who.userId, run: `review:${item}`, detail: { what }, key: `opened:${item}:${crypto.randomUUID()}` }]);
    const actions = await q(
      `SELECT id,run,kind,document,for_invoice,supplier,amount_paisa::float8 AS paisa,status,corrects,evidence FROM actions a
       WHERE document=$1 OR for_invoice=$1 ORDER BY created_at,document`,
      [about],
    );
    return { events: await caseOf(q, about), actions };
  });
}

/**
 * Writes one finding to the case record and asks for its corrections. Sent again, it changes nothing: the first
 * finding of an item stays, and a correction has one key.
 */
export async function takeFinding(deps: Deps, who: Actor, { item, document: about, finding, also, corrects }: z.infer<typeof Found>): Promise<{ corrections: Said[] }> {
  const run = `review:${item}`;
  const known = await deps.transact({ ...who }, async (q) => {
    const [looked] = await q("SELECT 1 FROM case_events WHERE step='opened' AND document=$1 AND actor=$2 AND run=$3 LIMIT 1", [about, who.userId, run]);
    if (!looked) return undefined;
    // Only what was done with this one document. Anything else in the list is left out.
    const wrong = await q<{ id: string; kind: Wanted["kind"] }>("SELECT id,kind FROM actions WHERE id=ANY($1) AND (document=$2 OR for_invoice=$2) AND kind=ANY($3) ORDER BY created_at", [corrects, about, Object.keys(CORRECTIONS)]);
    await record(q, [{ document: about, step: "reviewed", actor: who.userId, run, detail: { outcome: finding.outcome, ...(finding.error && { error: ERROR_WORDS[finding.error] }), because: finding.because, also, corrects: wrong.map((a) => a.id) }, key: `reviewed:${item}` }]);
    await decideDispute(q, who, about, run, finding.outcome === "wrong", finding.because);
    return wrong;
  });
  if (!known) throw new NotAllowed("This reviewer has not opened this case.");
  const corrections: Said[] = [];
  for (const { id, kind } of known) corrections.push(await request(deps, who, run, { kind: CORRECTIONS[kind], corrects: id }));
  return { corrections };
}
