import { z } from "zod";
import { Answers, fieldsOf, judge, Reading, type Facts, type OpenField } from "../../shared/src/extracted.ts";
import { record } from "./cases.ts";
import { NotAllowed } from "./lifecycle.ts";
import type { Actor, Deps, Query } from "./types.ts";

// A file becomes an invoice record here. The rule in shared/ is asked in the transaction that writes, whatever the portal
// has shown before, so a field that nobody is sure of never gets in.

export const NewDocument = z.strictObject({
  run: z.string().max(100).default(""),
  file: z.strictObject({ case: z.string().regex(/^file-[0-9a-f]{16}$/), name: z.string().max(100), source: z.enum(["upload", "email"]) }),
  reading: Reading,
  answers: Answers,
});
export type NewDocument = z.infer<typeof NewDocument>;
export type Recorded =
  | { status: "recorded"; document: string }
  | { status: "unsure"; open: OpenField[] }
  /** Another file has brought this document number already. `same` says whether it holds the same amounts. */
  | { status: "second_copy"; document: string; same: boolean }
  | { status: "impossible"; why: string };

const factsFrom = async (q: Query): Promise<Facts> => ({
  suppliers: (await q<{ supplier: string }>("SELECT supplier FROM inventory.suppliers ORDER BY supplier")).map((s) => s.supplier),
  async order(id) {
    const [order] = await q<{ supplier: string; lines: { sku: string; units: number; price_paisa: number }[] }>(
      `SELECT o.supplier,(SELECT coalesce(json_agg(json_build_object('sku',l.sku,'units',l.units,'price_paisa',l.price_paisa)),'[]') FROM inventory.purchase_order_lines l WHERE (l.org_id,l.po)=(o.org_id,o.po)) AS lines
       FROM inventory.purchase_orders o WHERE o.po=$1`,
      [id],
    );
    return order;
  },
});

/** Writes the record of one file, once. Asking again gives the same answer. */
export async function recordDocument(deps: Deps, actor: Actor, wanted: NewDocument): Promise<Recorded> {
  const { file, reading, answers, run } = wanted;
  // An answer is a person's. The worker reads files and can't confirm its own reading.
  for (const userId of new Set([actor.userId, ...Object.values(answers).map((a) => a.by)]))
    if (!(await deps.mayAct({ orgId: actor.orgId, userId }, "member"))) throw new NotAllowed("Only a member of this company does this.");
  if (Object.values(answers).some((a) => a.by === "service")) throw new NotAllowed("The worker can't confirm a field.");

  return deps.transact({ ...actor }, async (q): Promise<Recorded> => {
    const [before] = await q<{ document: string }>("SELECT detail->>'document' AS document FROM case_events WHERE key=$1", [`recorded:${file.case}`]);
    if (before) return { status: "recorded", document: before.document };
    const judged = await judge(reading, answers, await factsFrom(q));
    if ("open" in judged) return { status: "unsure", open: judged.open };
    if ("impossible" in judged) return { status: "impossible", why: judged.impossible };
    const r = judged.record;
    // Two files with the same number at the same moment: the second one waits here, and then finds the first.
    await q("SELECT pg_advisory_xact_lock(hashtextextended('document '||$1||' '||lower($2),0))", [actor.orgId, r.number]);
    const [other] = await q<{ invoice: string; same: boolean }>("SELECT invoice,(supplier=$2 AND total_paisa=$3 AND po IS NOT DISTINCT FROM $4) AS same FROM inventory.supplier_invoices WHERE lower(invoice)=lower($1)", [r.number, r.supplier, r.total_paisa, r.order]);
    if (other) {
      const detail = { what: "second copy", file: file.case, name: file.name, same_amounts: other.same ? "yes" : "no" };
      await record(q, [other.invoice, file.case].map((document) => ({ document, step: "received", actor: actor.userId, run, detail, key: `second:${file.case}:${document}` })));
      return { status: "second_copy", document: other.invoice, same: other.same };
    }
    await q("INSERT INTO inventory.supplier_invoices(org_id,invoice,supplier,form,po,invoice_date,due_date,total_paisa,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [actor.orgId, r.number, r.supplier, r.title, r.order, r.date, r.due, r.total_paisa, r.note]);
    await q(
      "INSERT INTO inventory.supplier_invoice_lines(org_id,invoice,line,sku,units,price_paisa) SELECT $1,$2,n,l->>'sku',(l->>'units')::int,(l->>'price_paisa')::int FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS t(l,n)",
      [actor.orgId, r.number, JSON.stringify(r.lines)],
    );
    const written = { what: "record written", document: r.number, file: file.case, name: file.name, source: file.source };
    const confirmed = fieldsOf(reading.invoice).filter((f) => answers[f.name]);
    await record(q, [
      { document: file.case, step: "received", actor: actor.userId, run, detail: written, key: `recorded:${file.case}` },
      { document: r.number, step: "received", actor: actor.userId, run, detail: written, key: `recorded:${file.case}:document` },
      ...confirmed.map((f) => ({
        document: r.number, step: "received" as const, actor: answers[f.name]!.by, run,
        detail: { what: "field confirmed", field: f.label, read: f.field.text?.slice(0, 100) ?? "nothing", page: f.field.page, confirmed: answers[f.name]!.value },
        key: `field:${file.case}:${f.name}`,
      })),
    ]);
    return { status: "recorded", document: r.number };
  });
}

/** For the form: the names that a person may choose from. */
export const suppliersOf = (deps: Deps, orgId: string) => deps.transact({ orgId }, async (q) => (await factsFrom(q)).suppliers);
