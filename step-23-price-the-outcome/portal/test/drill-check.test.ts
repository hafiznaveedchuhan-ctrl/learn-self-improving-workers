import { describe, expect, it } from "vitest";
import { countStates, differences, examine, type Booked, type Records } from "../../actions/scripts/drill-check.ts";

// The drill is only as good as its check. Here each kind of damage is made by hand, and the check must name it.

const at = (minute: number) => new Date(Date.UTC(2027, 0, 1, 9, minute));
/** One document in each state, all as it should be. */
function good(): { records: Records; booked: Booked[] } {
  const events = (document: string, ...steps: string[]) => steps.map((step) => ({ document, step }));
  const action = (id: string, document: string, status: string) => ({ id, document, kind: "mark_ready_to_pay", status, needs: 1 });
  return {
    records: {
      documents: ["PAID", "OPEN", "ODD", "NO", "CHANGED"],
      actions: [action("a1", "PAID", "confirmed"), action("a2", "OPEN", "waiting"), action("a3", "NO", "rejected"), action("a4", "CHANGED", "refused")],
      approvals: [{ action: "a1", user_id: "user_m", answer: "approve", at: at(1) }, { action: "a3", user_id: "user_m", answer: "reject", at: at(1) }, { action: "a4", user_id: "user_m", answer: "approve", at: at(1) }],
      ledger: [{ action: "a1", document: "PAID", kind: "mark_ready_to_pay", approved_by: ["user_m"], at: at(2) }],
      outbox: [{ action: "a1", confirmation: "ACC-1", attempts: 2 }],
      // A second run may report a match again after the first one had asked.
      events: [...events("PAID", "received", "matched", "asked", "matched", "approved", "acted", "confirmed"), ...events("OPEN", "received", "matched", "asked"), ...events("ODD", "received", "held", "held"), ...events("NO", "received", "matched", "asked", "rejected"), ...events("CHANGED", "received", "matched", "asked", "approved", "refused")],
      unfinished: [],
    },
    booked: [{ document: "PAID", confirmation: "ACC-1" }],
  };
}
const without = (r: Records, document: string, step: string) => (r.events = r.events.filter((e) => e.document !== document || e.step !== step));

describe("the check of a drill", () => {
  it("finds nothing wrong with good records, and gives each document its one state", () => {
    const { records, booked } = good();
    const { states, problems } = examine(records, booked);
    expect(problems).toEqual([]);
    expect(Object.fromEntries(states)).toEqual({ PAID: "settled", OPEN: "waiting", ODD: "held", NO: "held", CHANGED: "failed" });
    expect(countStates(states)).toEqual({ settled: 1, waiting: 1, held: 2, failed: 1 });
  });

  const damage: [string, RegExp, (r: Records, b: Booked[]) => unknown][] = [
    ["a lost document", /ODD: the case record received it 0 times/, (r) => (r.events = r.events.filter((e) => e.document !== "ODD"))],
    ["a document without a state", /ODD: .*no known state/, (r) => without(r, "ODD", "held")],
    ["a second booking", /PAID: accounting booked it 2 times/, (_, b) => b.push({ document: "PAID", confirmation: "ACC-2" })],
    ["a second ledger row", /PAID: 2 rows in the ledger/, (r) => r.ledger.push({ ...r.ledger[0]! })],
    ["a booking that the ledger does not know", /OPEN: accounting booked what is not in the ledger/, (_, b) => b.push({ document: "OPEN", confirmation: "ACC-2" })],
    ["a step that was done twice", /PAID: the case record says 2 times/, (r) => r.events.push({ document: "PAID", step: "acted" })],
    ["two live actions", /OPEN: more than one live action/, (r) => r.actions.push({ ...r.actions[1]!, id: "a9" })],
    ["no approval", /PAID: done with 0 approvals, and it needs 1/, (r) => (r.approvals = r.approvals.filter((a) => a.action !== "a1"))],
    ["an approval after the write", /PAID: done with 0 approvals/, (r) => (r.approvals[0]!.at = at(3))],
    ["the worker's own approval", /PAID: done with 0 approvals/, (r) => (r.approvals[0]!.user_id = "service")],
    ["one approval of two", /PAID: done with 1 approvals, and it needs 2/, (r) => (r.actions[0]!.needs = 2)],
    ["a payment after a no", /PAID: done, and a manager had rejected it/, (r) => r.approvals.push({ action: "a1", user_id: "user_n", answer: "reject", at: at(1) })],
    ["an invented approver", /PAID: the ledger names an approver/, (r) => r.ledger[0]!.approved_by.push("user_x")],
    ["a write that accounting has not confirmed", /PAID: the action is "done"/, (r) => ((r.actions[0]!.status = "done"), (r.outbox[0]!.confirmation = null))],
    ["another confirmation than accounting's", /PAID: .*not the one of accounting/, (_, b) => (b[0]!.confirmation = "ACC-7")],
    ["two records that disagree", /OPEN: the action layer says waiting, and the case record held/, (r) => (without(r, "OPEN", "asked"), r.events.push({ document: "OPEN", step: "held" }))],
    ["a document of nobody", /LT-1: something was done for it/, (_, b) => b.push({ document: "LT-1", confirmation: "ACC-3" })],
    ["unfinished work", /still paused/, (r) => r.unfinished.push("the company is still paused")],
  ];
  it.each(damage)("finds %s", (_name, expected, break_) => {
    const { records, booked } = good();
    break_(records, booked);
    expect(examine(records, booked).problems.join("\n")).toMatch(expected);
  });

  it("names what ended in another way than without the fault", () => {
    const { records, booked } = good();
    const { states } = examine(records, booked);
    expect(differences(states, states)).toEqual([]);
    const other = new Map(states).set("OPEN", "settled");
    other.delete("ODD");
    expect(differences(other, states)).toEqual(["OPEN: settled, and without the fault waiting", "ODD: no state, and without the fault held"]);
  });
});
