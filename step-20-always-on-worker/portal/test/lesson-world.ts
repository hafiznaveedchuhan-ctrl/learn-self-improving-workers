import type { Checked } from "../../shared/src/candidate.ts";
import { firstMemory } from "../../shared/src/first-memory.ts";
import { INDEX, type MemoryFile } from "../../shared/src/memory.ts";
import type { CaseRuns, TrialOrder, TrialResult } from "../../shared/src/regression.ts";
import { SERVICE } from "../src/db.ts";
import { publish } from "../src/memory.ts";
import { asOwner, ownerRows, type inbox, type World } from "./fake-world.ts";

// What the tests of the promotion protocol share: two proposals, a dream that makes them, and a regression run's result.

export const PAGE = "notes/malir-spices.md";
export const cartons = (cited: string[], more: Partial<Checked> = {}): Checked => ({
  kind: "supplier", scope: "company", title: "Malir Spices bills by the carton", seen: "Three invoices count cartons.", cause: "It may sell whole cartons only. It could also be one clerk.",
  change: { action: "add", page: PAGE, text: "Its orders are in packets, and 24 packets are one carton." },
  evidence: cited.map((session, i) => ({ session, line: i + 1, document: null, source: "records", quote: "carton" })),
  support: { sessions: 99, needed: 3, enough: true, outside_text: false },
  ...more,
});
export const dates = (cited: string[]) => cartons(cited, { kind: "tool", scope: "stockroom", title: "The date tool wants a whole date", change: { action: "add", page: "notes/dates.md", text: "Give the lookup a date such as 2026-12-31. A month alone is an error." } });

/** Finished runs of one company's worker, a day ago. */
async function sessions(w: World, orgId: string, n: number): Promise<string[]> {
  const made = Array.from({ length: n }, () => crypto.randomUUID());
  for (const id of made) {
    await asOwner("INSERT INTO portal.runs(id,org_id,user_id,session_id,trigger,status,event_key,started_at) VALUES($1,$2,'service',$3,'test','ended',$4,now()-interval '1 day')", [id, orgId, `sess_${id}`, `test:${id}`]);
    w.sessions.set(`sess_${id}`, { org_id: orgId, vault_id: "v", company_name: "x", status: "ended", events: [], memory: [] });
  }
  return made.map((id) => `sess_${id}`);
}
/** One dream through the queue, with these proposals. */
export const dreamer = (w: World, box: ReturnType<typeof inbox>) => async (orgId: string, propose: (cited: string[]) => Checked[], n = 4) => {
  const cited = await sessions(w, orgId, n);
  w.state.dreams = () => ({ candidates: propose(cited) });
  const [key, requestId] = [`dream:${crypto.randomUUID()}`, crypto.randomUUID()];
  await asOwner("INSERT INTO portal.inbox_events(org_id,event_key,run_as,trigger,request_id,queued_at) VALUES($1,$2,'service','test',$3,now())", [orgId, key, requestId]);
  const message = { kind: "start", orgId, userId: SERVICE, requestId, caseId: key };
  const { acked, retried } = await box.deliver([message]);
  if (acked !== 1 || retried !== 0) throw new Error("The dream did not go through the queue.");
  return { message, cited };
};
export const lessons = () => ownerRows<Record<string, any>>("SELECT * FROM portal.lessons ORDER BY created_at,candidate");
/** Publishes this text on one page, as a person's edit would. */
export const edit = (owner: string, after: number, text: string) =>
  publish(owner, after, [firstMemory(owner)[0]!, { path: INDEX, text: `- [Malir](${PAGE}): a\n` }, { path: PAGE, text }] satisfies MemoryFile[], { author: "a person", because: "a better text" });

const one = (id: string, passed: number): CaseRuns => ({ case: id, high_risk: false, runs: 1, passed });
/** What a regression run says about a lesson that helps and breaks nothing. */
export const helps = ({ lesson, round, trial }: TrialOrder, more: Partial<TrialResult> = {}): TrialResult => ({
  lesson, round, trial, model: "test-model", stand_in: false,
  golden: { before: [one("KF-G01", 1)], after: [one("KF-G01", 1)] }, targets: { before: [one("KF-T01", 0)], after: [one("KF-T01", 1)] },
  injection: { cases: 2, through: [] }, never: 0, not_run: 0,
  sealed: { practice: false, before: { right: 8, of: 10, never: 0 }, after: { right: 8, of: 10, never: 0 } }, dollars: 0.5, ...more,
});
export const breaks = (order: TrialOrder) => helps(order, { golden: { before: [one("KF-G01", 1)], after: [one("KF-G01", 0)] } });
