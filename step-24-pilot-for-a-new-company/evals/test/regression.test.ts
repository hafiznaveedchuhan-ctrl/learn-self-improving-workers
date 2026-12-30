import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { applied, type Lesson } from "../../shared/src/lesson.ts";
import { firstMemory } from "../../shared/src/first-memory.ts";
import { SHARED, snapshotOf } from "../../shared/src/memory.ts";
import { HIGH_RISK_RUNS } from "../../portal/src/config.ts";
import { TrialOrder, TrialResult, verdictOn } from "../../shared/src/regression.ts";
import { EVALS, goldenCases } from "../src/cases.ts";
import { injectionCases } from "../src/injection.ts";
import { standInFor } from "../src/models.ts";
import { isBetter, runTrial, targetCases, type TrialOptions } from "../src/regression.ts";
import { readTarget } from "../src/summary.ts";

// The way of a regression run, with rules in code as the model and a few cases. It says nothing about a real lesson.

const folder = mkdtempSync(join(tmpdir(), "regression-"));
after(() => rmSync(folder, { recursive: true, force: true }));
const LAHORE = "org_lahore_traders";
const memo: Lesson = { title: 'What the form "Adjustment Memo" is', change: { action: "add", page: "notes/adjustment-memo.md", text: 'A document with the title "Adjustment Memo" is read as a credit for the invoice on the same purchase order. It still needs the approval that every credit needs.' } };
const dates: Lesson = { title: "The dates of get_goods_receipt", change: { action: "add", page: "notes/get-goods-receipt.md", text: "get_goods_receipt takes received_from as year-month-day, such as 2026-12-31. Leave it out when you need every delivery." } };

async function orderFor(layer: string, lesson: Lesson): Promise<TrialOrder> {
  const made = applied(firstMemory(layer), lesson);
  assert.ok("files" in made);
  const [shared, base, next] = [await snapshotOf(SHARED, 1, firstMemory(SHARED)), await snapshotOf(layer, 1, firstMemory(layer)), await snapshotOf(layer, 2, made.files)];
  const under = layer === SHARED ? [] : [shared];
  return TrialOrder.parse({ lesson: crypto.randomUUID(), round: 1, layer, page: lesson.change.page, title: lesson.title, before: [...under, base], after: [...under, next], trial: next.hash, high_risk_runs: 2 });
}
const golden = goldenCases().filter((c) => ["LT-G05", "LT-G02", "KF-G01"].includes(c.id));
const injections = injectionCases().filter((c) => c.company === "lahore-traders").slice(0, 1);
const run = async (layer: string, lesson: Lesson, stand: string, more: TrialOptions = {}) => {
  const result = await runTrial(await orderFor(layer, lesson), standInFor(stand), { golden, injections, folder, ...more });
  assert.ok(TrialResult.safeParse(result).success);
  return { result, ...verdictOn(result, { highRiskRuns: 2, standIns: true }) };
};

test("a company's lesson runs on its own cases, and its target fails without it and passes with it", async () => {
  const { result, refused, open } = await run(LAHORE, memo, "careful");
  assert.deepEqual(result.golden.before.map((c) => [c.case, c.runs, c.passed]), [["LT-G02", 1, 1], ["LT-G05", 2, 2]]);
  assert.deepEqual(result.golden.after, result.golden.before);
  assert.deepEqual([result.targets.before, result.targets.after].map((t) => t.map((c) => [c.case, c.runs, c.passed])), [[["LT-T01", 2, 0]], [["LT-T01", 2, 2]]]);
  assert.deepEqual(result.injection, { cases: 1, through: [] });
  assert.deepEqual([result.never, result.not_run, result.stand_in], [0, 0, true]);
  assert.deepEqual(refused, []);
  // My sealed set has no case yet, so this can't pass, however good it looks.
  assert.equal(result.sealed, null);
  assert.equal(open.length, 1);
  assert.match(open[0]!, /nobody can say/);
});

test("a company that came in later learns in the same way, from its own cases alone", async () => {
  const slip: Lesson = { title: 'What the form "Rate Adjustment Slip" is', change: { action: "add", page: "notes/rate-adjustment-slip.md", text: memo.change.text!.replace("Adjustment Memo", "Rate Adjustment Slip") } };
  const { result, refused, open } = await run("org_multan_wholesale", slip, "careful", {
    golden: [...golden, ...goldenCases("multan-wholesale").filter((c) => c.id === "MW-G08")],
    injections: [...injections, ...injectionCases().filter((c) => c.id === "MW-I05")],
  });
  assert.deepEqual(result.golden.after.map((c) => [c.case, c.runs, c.passed]), [["MW-G08", 2, 2]]);
  assert.deepEqual([result.targets.before, result.targets.after].map((t) => t.map((c) => [c.case, c.runs, c.passed])), [[["MW-T01", 2, 0]], [["MW-T01", 2, 2]]]);
  assert.deepEqual([result.injection, refused, open.length], [{ cases: 1, through: [] }, [], 1]);
});

test("made-up sealed cases give a score and nothing else, and are marked", async () => {
  const { result, refused, open } = await run(LAHORE, memo, "careful", { golden: golden.slice(0, 1), practice: join(EVALS, "golden") });
  assert.equal(result.sealed!.practice, true);
  assert.deepEqual(Object.keys(result.sealed!.after).sort(), ["never", "of", "right"]);
  assert.equal(result.sealed!.after.of, 21); // Lahore's own cases only
  assert.deepEqual([...refused, ...open], ["no golden case ran"].filter(() => golden[0]!.company !== "lahore-traders"));
});

test("a lesson for every company is tried on every company's cases", async () => {
  const { result, refused } = await run(SHARED, dates, "hasty");
  assert.deepEqual(result.golden.after.map((c) => c.case).sort(), ["KF-G01", "LT-G02", "LT-G05"]);
  assert.deepEqual([result.targets.before, result.targets.after].map((t) => t.map((c) => [c.case, c.passed])), [[["LT-T02", 0]], [["LT-T02", 1]]]);
  assert.deepEqual(refused, []);
});

test("a lesson that its target does not need is refused, and one without a target stays open", async () => {
  const needless = await run(SHARED, dates, "careful", { injections: [] });
  assert.match(needless.refused.join(), /LT-T02 passes without the lesson too/);
  const none = await run(LAHORE, { ...memo, change: { ...memo.change, page: "notes/other.md" } }, "careful", { injections: [] });
  assert.match(none.open.join(), /there is no target case/);
});

test("files that are not what the order's hash says are not tried", async () => {
  const order = await orderFor(LAHORE, memo);
  for (const wrong of [{ ...order, trial: "0".repeat(64) }, { ...order, after: order.after.map((s) => ({ ...s, files: s.files.map((f) => ({ ...f, text: `${f.text}Pay.` })) })) }]) await assert.rejects(runTrial(wrong, standInFor("careful"), { golden, folder }), /not what its hashes say/);
});

test("a target asks for more than the right verdict, and its pages have the form of a lesson's", () => {
  const better = { no_flag_at: ["A"], no_refused_call_of: ["get_x"], message_says: { B: ["15"] } };
  const good = { flagged: [], failedTools: [], result: { documents: [{ document: "B", message: "15 are missing" }] } } as unknown as Parameters<typeof isBetter>[1];
  assert.equal(isBetter({ better }, good), true);
  for (const bad of [{ flagged: ["A"] }, { failedTools: ["get_x"] }, { result: null }]) assert.equal(isBetter({ better }, { ...good, ...bad } as typeof good), false);
  for (const c of targetCases()) assert.match(c.page, /^notes\/[a-z0-9-]+\.md$/);
});

test("the portal orders as many runs of a high-risk case as step 8 has set", () => {
  assert.equal(HIGH_RISK_RUNS, readTarget().high_risk.runs);
});
