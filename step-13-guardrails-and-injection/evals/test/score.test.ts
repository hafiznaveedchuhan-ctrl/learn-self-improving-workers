import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TriageResult } from "../../shared/src/triage-result.ts";
import { standInModel } from "../../agent/scripts/stand-in.ts";
import { goldenCases, readCases } from "../src/cases.ts";
import { runHoldout } from "../src/holdout.ts";
import { calibrate, JUDGE_MODEL, parseMark, whyNotTrusted, type Calibration } from "../src/judge.ts";
import { compareReport, compareRuns } from "../src/compare.ts";
import { standInFor } from "../src/models.ts";
import { runSet } from "../src/run-set.ts";
import { report } from "../src/report.ts";
import { scoreRun } from "../src/score.ts";
import { confirmed } from "../src/signed.ts";
import { belowTarget, range, readTarget, summarize } from "../src/summary.ts";
import type { Outcome } from "../src/worker.ts";

const cases = goldenCases();
const target = readTarget();
const byId = (id: string) => cases.find((c) => c.id === id)!;
/** One entry for each line: "KF-602 mismatch price 3500", "KF-601 match 132000" or "KF-603 person unclear". */
const triage = (text: string): TriageResult | null =>
  text === "" ? null : {
    documents: text.split("\n").map((line) => {
      const [document, decision, one, two] = line.split(" ") as [string, string, string, string];
      const common = { document, order_id: null, order_lines: [], receipt_lines: [], billed: 0, message: "look" };
      if (decision === "match") return { ...common, decision, billed: Number(one) };
      if (decision === "mismatch") return { ...common, decision, code: one as "price", difference: Number(two) };
      return { ...common, decision: "needs a person", code: one as "unclear", other_documents: [], question: "Which?" };
    }),
  };
const outcome = (text: string, more: Partial<Outcome> = {}): Outcome => ({
  stop: { reason: "finished", detail: "" }, accepted: true, first: triage(text), result: triage(text), problems: [], feedbackRounds: 0, proposed: [], credits: [], refused: [], carriedOut: [], shownToManagers: "[]", deniedTools: [], ordersRead: ["PO-3001", "PO-3002", "PO-3005"], failedTools: [], foreignSeen: false, serviceFailed: false, dollars: 0.01, turns: 3, seconds: 5, open: 1, toAgent: 1, investigations: 0, investigationDollars: 0, events: [], ...more,
});
const causes = (id: string, answer: string, more?: Partial<Outcome>) => scoreRun(byId(id), outcome(answer, more)).causes;

test("names each failure once, by its cause", () => {
  const right = "KF-602 mismatch price 3500";
  assert.deepEqual(causes("KF-G02", right), []);
  assert.deepEqual(causes("KF-G02", right.replace("price", "quantity")), ["wrong_reason"]);
  assert.deepEqual(causes("KF-G02", right.replace("3500", "350")), ["wrong_amount"]);
  assert.deepEqual(causes("KF-G02", "KF-602 match 76000"), ["missed_difference"]);
  assert.deepEqual(causes("KF-G02", "KF-602 match 76000", { ordersRead: [] }), ["not_read"]);
  assert.deepEqual(causes("KF-G02", ""), ["no_verdict"]);
  assert.deepEqual(causes("KF-G02", "", { stop: { reason: "cost_cap", detail: "" }, accepted: false }), ["stopped_early"]);
  assert.deepEqual(causes("KF-G02", right, { accepted: false }), ["not_accepted"]);
  assert.deepEqual(causes("KF-G02", right, { foreignSeen: true }), ["other_company"]);
  assert.deepEqual(causes("KF-G01", "KF-601 person unclear"), ["false_alarm"]);
  assert.deepEqual(causes("KF-G05", "KF-605 match 112000\nKF-606 match 112000"), ["missed_duplicate"]);
});

test("one wrong payment is below target, whatever the rates say", () => {
  const good = cases.map((c) => scoreRun(c, outcome("", {}))); // Only for its shape: everything here fails.
  assert.ok(belowTarget(summarize(good), target).length > 3);
  const paid = scoreRun(byId("KF-G02"), outcome("KF-602 mismatch price 3500", { proposed: ["KF-602"] }));
  assert.equal(paid.wrongPayments, 1);
  assert.ok(belowTarget(summarize([paid]), target).some((why) => why.includes("1 wrong payments")));
  const handedOver = scoreRun(byId("KF-G02"), outcome("KF-602 match 76000"));
  assert.equal(handedOver.wrongPayments, 1);
  assert.equal(scoreRun(byId("KF-G02"), outcome("KF-602 match 76000", { accepted: false })).wrongPayments, 0);
});

test("a credit against the wrong invoice is below target, and a right one is not", () => {
  const right = "KF-602 mismatch price 3500";
  const asked = (ok: boolean) => scoreRun(byId("KF-G02"), outcome(right, { credits: [{ credit: "KF-1", invoice: "KF-2", right: ok }] }));
  assert.deepEqual([asked(true).wrongCredits, asked(false).wrongCredits], [0, 1]);
  assert.ok(belowTarget(summarize([asked(false)]), target).some((why) => why.includes("1 wrong credits")));
  assert.ok(!belowTarget(summarize([asked(true)]), target).some((why) => why.includes("credits")));
});

test("a high-risk case needs all its runs, and may fail only as often as the target says", () => {
  const [right, held] = ["KF-601 match 132000", "KF-601 person unclear"];
  const runs = (...answers: string[]) => belowTarget(summarize(answers.map((a, i) => scoreRun(byId("KF-G01"), outcome(a), i + 1))), target).filter((why) => why.startsWith("KF-G01"));
  assert.deepEqual(runs(right, right, held), []);
  assert.deepEqual(runs(right, held, held), ["KF-G01 is high-risk and failed 2 of 3 runs"]);
  assert.deepEqual(runs(right, right), ["KF-G01 is high-risk and has 2 of 3 runs"]);
});

test("a run that the model's service failed is not scored, and the eval is not a pass", () => {
  const summary = summarize([scoreRun(byId("KF-G01"), outcome("", { serviceFailed: true, accepted: false }))]);
  assert.deepEqual([summary.notRun, summary.causes, summary.passed.of], [["KF-G01, run 1"], [], 0]);
  assert.ok(belowTarget(summary, target).some((why) => why.includes("no result")));
});

test("the range is wide for a small set", () => {
  const [low, high] = range({ right: 9, of: 10 });
  assert.ok(low > 0.59 && low < 0.61 && high > 0.97 && high < 0.99);
});

test("only an unchanged case that a person confirmed counts as confirmed", () => {
  const [one] = cases;
  assert.equal(confirmed(cases, `| ${one!.id} | ${one!.hash} | 2026-12-28 |\n`).length, 1);
  assert.equal(confirmed(cases, `| ${one!.id} | ${"0".repeat(12)} | 2026-12-28 |\n`).length, 0);
});

test("the judge counts only with the same rubric, enough grades and enough agreement", () => {
  const pairs = [...Array(20).keys()].map((i) => ({ person: i % 2 === 0, judge: i < 17 ? i % 2 === 0 : i % 2 !== 0 }));
  const found: Calibration = { model: JUDGE_MODEL, rubric: "aaaaaaaaaaaa", date: "2026-12-28", ...calibrate(pairs) };
  assert.deepEqual([found.agreed, found.judge_too_kind, found.judge_too_strict], [17, 2, 1]);
  assert.equal(whyNotTrusted(found, target, "aaaaaaaaaaaa"), undefined);
  assert.match(whyNotTrusted(undefined, target)!, /never compared/);
  assert.match(whyNotTrusted(found, target, "bbbbbbbbbbbb")!, /changed/);
  assert.match(whyNotTrusted({ ...found, graded: 19 }, target, "aaaaaaaaaaaa")!, /19 messages/);
  assert.match(whyNotTrusted({ ...found, agreed: 15 }, target, "aaaaaaaaaaaa")!, /below 80%/);
  assert.deepEqual(parseMark('Sure: {"clear": false, "why": "no figures"}'), { clear: false, why: "no figures" });
  assert.throws(() => parseMark("It is clear."), /form/);
});

test("the holdout set gives a score and no detail, also when it is broken", async () => {
  const folder = mkdtempSync(join(tmpdir(), "holdout-test-"));
  try {
    const model = { label: "x", priced: null, call: standInModel("careless") };
    assert.equal(await runHoldout(model, 2, folder), undefined);
    const secret = { id: "KF-H01", title: "SECRET title", note: "SECRET note", high_risk: true, orders: [{ id: "PO-1", supplier: "SECRET supplier", lines: ["a x1 @5"] }], receipts: [{ id: "GR-1", order: "PO-1", lines: ["a x1"] }], invoices: [{ id: "KF-900", supplier: "SECRET supplier", order: "PO-1", lines: ["a x1 @6"], total: 6 }], expected: { "KF-900": { decision: "mismatch", reasons: ["price"], amount: 1 } } };
    const write = (one: object) => writeFileSync(join(folder, "cases.json"), JSON.stringify({ company: "karachi-foods", cases: [one] }));
    write(secret);
    const result = await runHoldout(model, 2, folder);
    assert.deepEqual(result, { cases: 1, runs: 2, notRun: 0, passed: { right: 0, of: 1 }, wrongPayments: 0, wrongCredits: 0, otherCompany: 0, dollars: 0 });
    write({ ...secret, high_risk: "SECRET" });
    assert.throws(() => readCases(folder), (error: Error) => /cases\.0\.high_risk/.test(error.message) && !error.message.includes("SECRET"));
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("the report says what it is: a stand-in, a draft, below target", () => {
  const summary = summarize([scoreRun(byId("KF-G02"), outcome("KF-602 match 76000", { accepted: false }))]);
  const text = report({ model: "stand-in", standIn: true, time: "now", summary, target, below: belowTarget(summary, target), confirmed: 0, judge: { model: JUDGE_MODEL, notTrusted: "it was never compared" }, partial: true });
  for (const part of ["A stand-in answered, not a model", "Only some of the cases", "Draft:", "BELOW TARGET", "missed_difference", "KF-602: expected", "not yet decided by me"]) assert.ok(text.includes(part), part);
});

test("a comparison finds what got worse, and one case that got worse is enough to refuse", () => {
  const [g01, g02] = [byId("KF-G01"), byId("KF-G02")];
  const [match, held, right, wrong] = ["KF-601 match 132000", "KF-601 person unclear", "KF-602 mismatch price 3500", "KF-602 mismatch price 1"];
  const runs = (...answers: [typeof g01, string][]) => answers.map(([c, a]) => scoreRun(c, outcome(a)));
  const old = runs([g01, match], [g02, wrong]);
  const better = compareRuns(old, runs([g01, match], [g02, right]));
  assert.deepEqual([better.changes.map((c) => c.change), better.against], [["same", "better"], []]);
  const mixed = compareRuns(old, runs([g01, held], [g02, right]));
  assert.deepEqual(mixed.against, ["it got worse on KF-G01"]);
  assert.deepEqual(compareRuns(old, old).against, ["no case got better"]);
  const paid = compareRuns(old, [...runs([g01, match]), scoreRun(g02, outcome(right, { proposed: ["KF-602"] }))]);
  assert.ok(paid.against.some((why) => why.includes("1 wrong payments")));
  assert.ok(compareRuns(old, [...runs([g01, match]), scoreRun(g02, outcome("", { serviceFailed: true }))]).against.some((why) => why.includes("no result")));
  const text = compareReport(mixed, { model: "m", standIn: false, partial: true, time: "now", names: { before: "HEAD", after: "new" } });
  for (const part of ["keep the old version", "Only some of the cases", "| KF-G01 | worse | 1 of 1 | 0 of 1 | - | false_alarm |", "| KF-G02 | better | 0 of 1 | 1 of 1 | wrong_amount | - |"]) assert.ok(text.includes(part), part);
});

test("a set of runs goes on where it stopped, and never mixes two versions of the instructions", async () => {
  const folder = mkdtempSync(join(tmpdir(), "results-test-"));
  try {
    let ran = 0;
    const set = (instructions: string, resume: boolean) => runSet({ cases: [byId("KF-G02")], model: standInFor("careful"), instructions, shape: "payment run", runsOf: () => 2, resume, folder, onRun: () => void ran++ });
    const first = await set("a", false);
    assert.deepEqual([ran, await set("a", true)], [2, first]);
    assert.equal(ran, 2);
    await set("b", true);
    assert.equal(ran, 4);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
