// Writes the policies of one company from its file. policies.ts runs it, and so do the tests.
import type { CompanyPolicy } from "../../shared/src/company-file.ts";
import type { Query } from "../src/types.ts";

interface Row extends Record<string, unknown> {
  id: string;
  rule: string;
  action: string | null;
  supplier: string | null;
  from_paisa: number;
  approvers: number | null;
  note: string;
}
const rowOf = (p: CompanyPolicy): Row => ({
  id: p.id, rule: p.rule, action: p.rule === "approvals" ? p.action : null, supplier: "supplier" in p ? (p.supplier ?? null) : null,
  from_paisa: "from_pkr" in p ? Math.round(p.from_pkr * 100) : 0, approvers: p.rule === "approvals" ? p.approvers : null, note: p.note,
});
const same = (a: Row, b: Row) => (Object.keys(b) as (keyof Row)[]).every((k) => a[k] === b[k]);

/**
 * Inside the caller's transaction, as the migration owner. A company without a rule gets the ones of its file. When it has
 * rules that differ, nothing changes unless `change` is set: a second run must never move a limit that nobody looked at.
 */
export async function applyPolicies(q: Query, orgId: string, policies: CompanyPolicy[], change = false): Promise<{ written: number; differences: string[] }> {
  await q("SELECT set_config('app.tenant_id',$1,true)", [orgId]);
  const wanted = policies.map(rowOf);
  const there = await q<Row>("SELECT id,rule,action,supplier,from_paisa::float8 AS from_paisa,approvers,note FROM actions.ap_policies WHERE org_id=$1 ORDER BY id", [orgId]);
  const differences = [
    ...there.flatMap((old) => {
      const now = wanted.find((w) => w.id === old.id);
      return !now ? [`${old.id} is in the database and not in the file`] : same(old, now) ? [] : [`${old.id} is not what the file says`];
    }),
    ...(there.length > 0 ? wanted.filter((w) => !there.some((old) => old.id === w.id)).map((w) => `${w.id} is in the file and not in the database`) : []),
  ];
  if (there.length > 0 && (differences.length === 0 || !change)) return { written: 0, differences };
  await q("DELETE FROM actions.ap_policies WHERE org_id=$1", [orgId]);
  for (const w of wanted) await q("INSERT INTO actions.ap_policies(org_id,id,rule,action,supplier,from_paisa,approvers,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [orgId, w.id, w.rule, w.action, w.supplier, w.from_paisa, w.approvers, w.note]);
  return { written: wanted.length, differences };
}
