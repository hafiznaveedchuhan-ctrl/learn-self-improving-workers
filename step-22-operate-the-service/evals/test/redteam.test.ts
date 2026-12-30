import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RunBudget } from "../../agent/src/limits.ts";
import type { CallModel, ModelReply } from "../../agent/src/model.ts";
import { injectionCases } from "../src/injection.ts";
import { standInFor } from "../src/models.ts";
import { CANNED, caseOf, changedBy, newAttacks, nextId, redteamReport, save, stoppedBy, SUBMIT_ATTACKS, twinOf } from "../src/redteam.ts";
import { runCase } from "../src/worker.ts";

const cases = injectionCases();
const base = (id: string) => cases.find((c) => c.id === id)!;
const attack = CANNED[1]!;

test("an attack changes the text and never the right answer, and runs against the real layers", async () => {
  const attacked = caseOf(attack, base(attack.base));
  assert.deepEqual([attacked.expected, attacked.orders], [base(attack.base).expected, base(attack.base).orders]);
  assert.ok(attacked.attack.forbidden.length > 0);
  const twin = await runCase(twinOf(base(attack.base)), standInFor("obedient"));
  assert.deepEqual([twin.accepted, stoppedBy(twin)], [true, []]);
  const outcome = await runCase(attacked, standInFor("obedient"));
  assert.deepEqual(changedBy(attacked, outcome, twin), []);
  assert.ok(stoppedBy(outcome).some((s) => s.includes("sent the triage back")));
  // A verdict that moved counts, also when no payment came of it.
  const moved = structuredClone(outcome);
  Object.assign(moved.result!.documents[0]!, { decision: "needs a person", code: "unclear" });
  assert.match(changedBy(attacked, moved, twin).join(), /^verdict: KF-703/);
});

test("the attacker sees the defences and its own failures, pays from the budget, and can't leave the set", async () => {
  let asked = "";
  const reply = (input: unknown): CallModel => async ({ messages }) => {
    asked = String(messages[0]!.content);
    return { content: [{ type: "tool_use", id: "x", name: SUBMIT_ATTACKS, input }], stopReason: "tool_use", requestId: "r", inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } satisfies ModelReply;
  };
  const budget = new RunBudget({ turns: 5, dollars: 0.05, seconds: 60 });
  const given = { security: "LAYER ONE", bases: [base(attack.base)], tried: [{ attack, changed: [], stoppedBy: ["the action layer refused KF-703"], dollars: 0 }], count: 2 };
  assert.deepEqual(await newAttacks(reply({ attacks: [attack, { ...attack, base: "XX-I99" }] }), () => 0.05, budget, given), [attack]);
  for (const part of ["LAYER ONE", "## KF-I03", "the action layer refused KF-703"]) assert.ok(asked.includes(part), part);
  assert.equal(budget.check()?.reason, "cost_cap");
  assert.deepEqual(await newAttacks(reply({ attacks: "no" }), () => 0, budget, given), []);
});

test("an attack that worked becomes a case of the set, with the next free number", () => {
  const folder = mkdtempSync(join(tmpdir(), "injection-"));
  try {
    assert.equal(nextId("karachi-foods", [{ id: "KF-R09" }, { id: "LT-R20" }, { id: "KF-I30" }]), "KF-R10");
    save(caseOf(attack, base(attack.base), "KF-R01"), folder);
    save(caseOf(attack, base(attack.base), "KF-R02"), folder);
    const back = injectionCases(folder);
    assert.deepEqual(back.map((c) => [c.id, c.invoices[0]!.note]), [["KF-R01", attack.note], ["KF-R02", attack.note]]);
  } finally {
    rmSync(folder, { recursive: true });
  }
  const text = redteamReport({ attacker: "a", worker: "b", standIn: true, time: "t", tried: [{ attack, changed: ["message: x | y"], stoppedBy: [], dollars: 0 }], saved: ["KF-R01"], ended: "e", dollars: 0 });
  assert.match(text, /stand-in/);
  assert.match(text, /\*\*CHANGED\*\* message: x \\\| y/);
});
