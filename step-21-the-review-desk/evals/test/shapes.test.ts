import assert from "node:assert/strict";
import { test } from "node:test";
import { goldenCases } from "../src/cases.ts";
import { standInFor } from "../src/models.ts";
import { scoreRun, type RunScore } from "../src/score.ts";
import { againstSubagent, numbersOf, shapesReport } from "../src/shapes.ts";
import { runCase, SHAPES, type Shape } from "../src/worker.ts";

const cases = goldenCases();
const model = standInFor("careful");
const outcomes = {} as Record<Shape, Awaited<ReturnType<typeof runCase>>[]>;
const scores = {} as Record<Shape, RunScore[]>;
for (const shape of SHAPES) {
  outcomes[shape] = [];
  for (const c of cases) outcomes[shape].push(await runCase(c, model, { shape }));
  scores[shape] = outcomes[shape].map((o, i) => scoreRun(cases[i]!, o));
}

test("every shape decides every document once, and only a payment run keeps the matches from the agent", () => {
  for (const shape of SHAPES)
    cases.forEach((c, i) => {
      const o = outcomes[shape][i]!;
      const matches = Object.values(c.expected).filter((e) => e.decision === "match").length;
      assert.deepEqual(o.result!.documents.map((d) => d.document).sort(), Object.keys(c.expected).sort(), `${shape}, ${c.id}`);
      assert.equal(o.open, Object.keys(c.expected).length);
      assert.equal(o.toAgent, shape === "agent alone" ? o.open : o.open - matches, `${shape}, ${c.id}`);
      if (shape !== "agent alone" && o.toAgent === 0) assert.deepEqual([o.turns, o.events.filter((e) => e.type === "model.completed").length], [0, 0]);
    });
  assert.ok(outcomes["payment run"].some((o) => o.toAgent === 0) && outcomes["payment run"].some((o) => o.toAgent > 0));
});

test("a careful worker passes in every shape, and the subagent works in one of them only", () => {
  for (const shape of SHAPES) {
    const n = numbersOf(shape, scores[shape]);
    assert.deepEqual([n.passed, n.wrongPayments, n.otherCompany], [{ right: cases.length, of: cases.length }, 0, 0], shape);
    assert.equal(n.investigations > 0, shape === "payment run", shape);
  }
});

test("the real action layer lets every match wait for a manager, and nothing else but the right credits", () => {
  for (const shape of SHAPES) {
    cases.forEach((c, i) => {
      const o = outcomes[shape][i]!;
      const matches = Object.entries(c.expected).flatMap(([id, e]) => (e.decision === "match" ? [id] : []));
      assert.deepEqual([...o.proposed].sort(), matches.sort(), `${shape}, ${c.id}`);
      assert.ok(o.credits.every((one) => one.right), `${shape}, ${c.id}`);
      assert.deepEqual(o.refused, [], `${shape}, ${c.id}`);
    });
    assert.ok(outcomes[shape].some((o) => o.credits.length > 0), shape);
  }
});

test("the subagent stays only when a case got better, none got worse, and it was used", () => {
  const c = cases.find((one) => Object.values(one.expected).some((e) => e.decision !== "match"))!;
  const good = scores["payment run"][cases.indexOf(c)]!;
  const bad: RunScore = { ...good, passed: false, causes: ["wrong_reason"] };
  assert.ok(good.investigations > 0);
  assert.deepEqual(againstSubagent([good], [bad]), []);
  assert.deepEqual(againstSubagent([good], [good]), ["no case got better"]);
  assert.ok(againstSubagent([bad], [good]).some((why) => why.includes("got worse")));
  assert.deepEqual(againstSubagent([{ ...good, investigations: 0 }], [bad]), ["the agent never called it"]);
});

test("cost is counted for each open invoice, and the report says what a stand-in can't show", () => {
  const [one] = scores["payment run"];
  const two = [{ ...one!, open: 3, dollars: 0.02, seconds: 4 }, { ...one!, open: 1, dollars: 0.02, seconds: 8 }];
  assert.deepEqual([numbersOf("payment run", two).dollarsPerInvoice, numbersOf("payment run", two).seconds], [0.01, { middle: 8, slowest: 8 }]);
  const about = { scores, model: "m", partial: false, confirmed: 0, time: "now" };
  const standIn = shapesReport({ ...about, standIn: true });
  assert.ok(standIn.includes("A stand-in answered, not a model") && standIn.includes("A stand-in can't answer this") && standIn.includes("Draft:"));
  const real = shapesReport({ ...about, standIn: false });
  assert.ok(real.includes("**No: no case got better.** Take `investigate_exception` out"));
  assert.ok(!real.includes("stand-in"));
});
