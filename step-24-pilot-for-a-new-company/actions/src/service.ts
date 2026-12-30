import { z } from "zod";
import { record } from "./cases.ts";
import { NotAllowed } from "./lifecycle.ts";
import type { Actor, Deps, Query } from "./types.ts";

// What the case record says about the service: when each arrival had its verdict, and how many documents were held. It also
// keeps Stockroom's hold on a company in the history of every case that has to wait for its end.

const document = z.string().min(1).max(40);
export const Arrival = z.strictObject({ id: z.string().min(1).max(100), document, since: z.iso.datetime() });
export const Hold = z.strictObject({ hold: z.uuid(), what: z.enum(["paused", "resumed"]), because: z.string().min(1).max(300) });

/** A verdict that somebody can use. A document that a run gave up on is held too, and has none. */
const VERDICT = "e.step IN ('matched','held') AND e.detail->>'verdict' IS DISTINCT FROM 'none'";

/** The first verdict after each arrival. `open` is false when the document needs none any more: it was settled in another way. */
export const verdictsAfter = (q: Query, arrivals: z.infer<typeof Arrival>[]) =>
  q(
    `SELECT a.id,(SELECT min(e.at) FROM case_events e WHERE e.document=a.document AND e.at>=a.since AND ${VERDICT}) AS at,
      EXISTS(SELECT FROM inventory.supplier_invoices i WHERE i.invoice=a.document AND i.status='open') AS open
     FROM jsonb_to_recordset($1::jsonb) AS a(id text,document text,since timestamptz)`,
    [JSON.stringify(arrivals)],
  );

/** Of the documents with a verdict, how many were held for a person: in the last day, and in the week before it. */
export async function heldShare(q: Query): Promise<{ day: { hits: number; of: number }; before: { hits: number; of: number } }> {
  const [row] = await q<{ day_held: number; day_of: number; before_held: number; before_of: number }>(
    `SELECT count(DISTINCT document) FILTER (WHERE step='held' AND at>=now()-interval '1 day')::int AS day_held,count(DISTINCT document) FILTER (WHERE at>=now()-interval '1 day')::int AS day_of,
      count(DISTINCT document) FILTER (WHERE step='held' AND at<now()-interval '1 day')::int AS before_held,count(DISTINCT document) FILTER (WHERE at<now()-interval '1 day')::int AS before_of
     FROM case_events e WHERE at>=now()-interval '8 days' AND ${VERDICT}`,
  );
  return { day: { hits: row!.day_held, of: row!.day_of }, before: { hits: row!.before_held, of: row!.before_of } };
}

/** Writes the hold, or its end, to every case that it stops. Told again, it adds nothing. */
export async function recordHold(deps: Deps, who: Actor, { hold, what, because }: z.infer<typeof Hold>): Promise<number> {
  if (!(await deps.mayAct(who, "operator"))) throw new NotAllowed("Only an operator of Stockroom stops a company's worker.");
  const run = `hold:${hold}`;
  return deps.transact({ ...who }, async (q) => {
    // The end goes to the same cases as the beginning, also when one of them was settled meanwhile.
    const cases = await (what === "paused" ? q<{ document: string }>("SELECT invoice AS document FROM inventory.supplier_invoices WHERE status='open'") : q<{ document: string }>("SELECT document FROM case_events WHERE step='paused' AND run=$1", [run]));
    await record(q, cases.map(({ document: about }) => ({ document: about, step: what, actor: who.userId, run, detail: { because }, key: `${what}:${hold}:${about}` })));
    return cases.length;
  });
}
