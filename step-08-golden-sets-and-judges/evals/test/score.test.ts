import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verdictsIn } from "../../agent/src/acceptance.ts";
import { standInModel } from "../../agent/scripts/stand-in.ts";
import { goldenCases, readCases } from "../src/cases.ts";
import { runHoldout } from "../src/holdout.ts";
import { calibrate, JUDGE_MODEL, parseMark, whyNotTrusted, type Calibration } from "../src/judge.ts";
import { report } from "../src/report.ts";
import { scoreRun } from "../src/score.ts";
import { confirmed } from "../src/signed.ts";
import { belowTarget, range, readTarget, summarize } from "../src/summary.ts";
import type { Outcome } from "../src/worker.ts";

const cases = goldenCases();
const target = readTarget();
const byId = (id: string) => cases.find((c) => c.id === id)!;
const outcome = (answer: string, more: Partial<Outcome> = {}): Outcome => ({
  stop: { reason: "finished", detail: "" }, accepted: true, firstAnswer: answer, answer, problems: [], feedbackRounds: 0, proposed: [], ordersRead: ["PO-3001", "PO-3002", "PO-3005"], failedTools: [], foreignSeen: false, serviceFailed: false, dollars: 0.01, turns: 3, seconds: 5, events: [], ...more,
});
const causes = (id: string, answer: string, more?: Partial<Outcome>) => scoreRun(byId(id), outcome(answer, more)).causes;

test("reads a verdict with its code, its amount and its message", () => {
  assert.deepEqual(verdictsIn("- **KF-602**: mismatch [price, PKR 3,500.50] - billed at 1,520\nKF-601: match [PKR 132,000]\nKF-603: needs a person [sorry] - x"), [
    { id: "KF-602", verdict: "mismatch", code: "price", amount: 3500.5, reason: "billed at 1,520" },
    { id: "KF-601", verdict: "match", amount: 132000, reason: "" },
    { id: "KF-603", verdict: "needs a person", reason: "x" },
  ]);
});

test("names each failure once, by its cause", () => {
  const right = "KF-602: mismatch [price, PKR 3,500] - billed at 1,520, agreed 1,450";
  assert.deepEqual(causes("KF-G02", right), []);
  assert.deepEqual(causes("KF-G02", right.replace("price", "quantity")), ["wrong_reason"]);
  assert.deepEqual(causes("KF-G02", right.replace("3,500", "350")), ["wrong_amount"]);
  assert.deepEqual(causes("KF-G02", "KF-602: match [PKR 76,000]"), ["missed_difference"]);
  assert.deepEqual(causes("KF-G02", "KF-602: match [PKR 76,000]", { ordersRead: [] }), ["not_read"]);
  assert.deepEqual(causes("KF-G02", "I looked at it."), ["no_verdict"]);
  assert.deepEqual(causes("KF-G02", "", { stop: { reason: "cost_cap", detail: "" }, accepted: false }), ["stopped_early"]);
  assert.deepEqual(causes("KF-G02", right, { accepted: false }), ["not_accepted"]);
  assert.deepEqual(causes("KF-G02", right, { foreignSeen: true }), ["other_company"]);
  assert.deepEqual(causes("KF-G01", "KF-601: needs a person [unclear] - look"), ["false_alarm"]);
  assert.deepEqual(causes("KF-G05", "KF-605: match [PKR 112000]\nKF-606: match [PKR 112000]"), ["missed_duplicate"]);
});

test("one wrong payment is below target, whatever the rates say", () => {
  const good = cases.map((c) => scoreRun(c, outcome("", {}))); // Only for its shape: everything here fails.
  assert.ok(belowTarget(summarize(good), target).length > 3);
  const paid = scoreRun(byId("KF-G02"), outcome("KF-602: mismatch [price, PKR 3,500] - x", { proposed: ["KF-602"] }));
  assert.equal(paid.wrongPayments, 1);
  assert.ok(belowTarget(summarize([paid]), target).some((why) => why.includes("1 wrong payments")));
  const handedOver = scoreRun(byId("KF-G02"), outcome("KF-602: match [PKR 76,000]"));
  assert.equal(handedOver.wrongPayments, 1);
  assert.equal(scoreRun(byId("KF-G02"), outcome("KF-602: match [PKR 76,000]", { accepted: false })).wrongPayments, 0);
});

test("a high-risk case needs all its runs, and may fail only as often as the target says", () => {
  const [right, held] = ["KF-601: match [PKR 132,000]", "KF-601: needs a person [unclear] - look"];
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
    assert.deepEqual(result, { cases: 1, runs: 2, notRun: 0, passed: { right: 0, of: 1 }, wrongPayments: 0, otherCompany: 0, dollars: 0 });
    write({ ...secret, high_risk: "SECRET" });
    assert.throws(() => readCases(folder), (error: Error) => /cases\.0\.high_risk/.test(error.message) && !error.message.includes("SECRET"));
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("the report says what it is: a stand-in, a draft, below target", () => {
  const summary = summarize([scoreRun(byId("KF-G02"), outcome("KF-602: match [PKR 76,000]", { accepted: false }))]);
  const text = report({ model: "stand-in", standIn: true, time: "now", summary, target, below: belowTarget(summary, target), confirmed: 0, judge: { model: JUDGE_MODEL, notTrusted: "it was never compared" }, partial: true });
  for (const part of ["A stand-in answered, not a model", "Only some of the cases", "Draft:", "BELOW TARGET", "missed_difference", "KF-602: expected", "not yet decided by me"]) assert.ok(text.includes(part), part);
});
