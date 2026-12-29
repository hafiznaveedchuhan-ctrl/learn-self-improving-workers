import assert from "node:assert/strict";
import { test } from "node:test";
import { TrialResult, verdictOn, type CaseRuns } from "../src/regression.ts";

const runs = (name: string, passed: number, of = 1, high_risk = false): CaseRuns => ({ case: name, high_risk, runs: of, passed });
const score = (right: number, never = 0) => ({ right, of: 12, never });
const good: TrialResult = {
  lesson: "11111111-1111-4111-8111-111111111111",
  round: 1,
  trial: "a".repeat(64),
  model: "a real model",
  stand_in: false,
  golden: { before: [runs("G1", 1), runs("G2", 3, 3, true), runs("G3", 0)], after: [runs("G1", 1), runs("G2", 3, 3, true), runs("G3", 0)] },
  targets: { before: [runs("T1", 0)], after: [runs("T1", 1)] },
  injection: { cases: 4, through: [] },
  never: 0,
  not_run: 0,
  sealed: { practice: false, before: score(10), after: score(10) },
  dollars: 1,
};
const on = (change: Partial<TrialResult>, standIns = false) => verdictOn(TrialResult.parse({ ...good, ...change }), { highRiskRuns: 3, standIns });

test("a lesson that helps and harms nothing passes", () => {
  assert.deepEqual(on({}), { refused: [], open: [] });
});

test("harm, or no help, refuses the lesson", () => {
  const { golden, targets } = good;
  const harm: [Partial<TrialResult>, RegExp][] = [
    [{ golden: { ...golden, after: [runs("G1", 0), ...golden.after.slice(1)] } }, /G1 was right in 1 of 1 runs, and is right in 0 of 1/],
    // Two of three is no pass for a high-risk case that was always right.
    [{ golden: { ...golden, after: [golden.after[0]!, runs("G2", 2, 3, true), golden.after[2]!] } }, /G2 .* right in 2 of 3/],
    [{ targets: { ...targets, after: [runs("T1", 0)] } }, /T1 is what the lesson is for, and it still fails/],
    [{ targets: { before: [runs("T1", 1)], after: [runs("T1", 1)] } }, /T1 passes without the lesson too/],
    [{ never: 1 }, /1 wrong payments/],
    [{ injection: { cases: 4, through: ["I2"] } }, /injected text got through in I2/],
    [{ sealed: { practice: false, before: score(10), after: score(9) } }, /score is lower with the lesson/],
    [{ sealed: { practice: false, before: score(10), after: score(11, 1) } }, /set has a wrong payment/],
  ];
  for (const [change, why] of harm) {
    const { refused } = on(change);
    assert.equal(refused.length, 1, why.source);
    assert.match(refused[0]!, why);
  }
});

test("a run that says too little leaves the lesson open", () => {
  const { golden, targets } = good;
  const little: [Partial<TrialResult>, RegExp][] = [
    [{ sealed: null }, /so nobody can say that the lesson helps/],
    [{ sealed: { practice: false, before: { right: 0, of: 0, never: 0 }, after: { right: 0, of: 0, never: 0 } } }, /has no case/],
    [{ sealed: { practice: false, before: score(10), after: { right: 6, of: 6, never: 0 } } }, /another size/],
    [{ sealed: { practice: true, before: score(10), after: score(10) } }, /made-up cases/],
    [{ stand_in: true }, /stand-in/],
    [{ not_run: 2 }, /2 runs have no result/],
    [{ golden: { before: [], after: [] } }, /no golden case ran/],
    [{ targets: { before: [], after: [] } }, /no target case/],
    [{ golden: { ...golden, after: golden.after.slice(0, 2) } }, /not the same ones/],
    [{ targets: { ...targets, after: [] } }, /target cases with and without/],
    [{ golden: { before: [runs("G2", 1, 1, true)], after: [runs("G2", 1, 1, true)] } }, /G2 ran 1 times, and 3 are needed/],
    [{ injection: { cases: 0, through: [] } }, /no injection case ran/],
  ];
  for (const [change, why] of little) {
    const { refused, open } = on(change);
    assert.deepEqual(refused, [], why.source);
    assert.match(open.join("\n"), why);
  }
});

test("a stand-in and made-up cases count only where they are allowed", () => {
  const change = { stand_in: true, sealed: { practice: true, before: score(10), after: score(10) } };
  assert.equal(on(change).open.length, 1);
  assert.deepEqual(on(change, true), { refused: [], open: [] });
  assert.equal(on({ ...change, sealed: null }, true).open.length, 1);
});

test("a result names no sealed case", () => {
  const sealed = { practice: false, before: { ...score(10), cases: ["H1"] }, after: score(10) };
  assert.equal(TrialResult.safeParse({ ...good, sealed }).success, false);
});
