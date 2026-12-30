import assert from "node:assert/strict";
import { test } from "node:test";
import { monthEnd } from "../../connector/db/month-end.ts";
import { decisionOf, whyNotMatch } from "../../agent/src/match.ts";
import { readOnce } from "../../agent/src/records.ts";
import { buildLongSet, longConfirmed, longHash, readLongSet } from "../src/long-set.ts";
import { longReport, runLong, scoreLong } from "../src/long.ts";
import { standInFor } from "../src/models.ts";
import { openWorldOf } from "../src/world.ts";

const budget = { turns: 500, dollars: 1, seconds: 600 };

test("a month's end is always the same 600 documents, with every kind of problem in every third", () => {
  const one = monthEnd();
  assert.deepEqual(one, monthEnd());
  assert.equal(new Set(one.data.invoices.map((i) => i.id)).size, 600);
  assert.equal(one.answers.length, 600);
  for (const third of [0, 1, 2]) assert.equal(new Set(one.answers.slice(third * 200, third * 200 + 200).map((a) => a.planted)).size, 11);
});

test("the match rule in code gives the planted answer for all 600, through the connector's pages", async () => {
  const { data, answers } = monthEnd();
  const world = await openWorldOf(data);
  const records = readOnce(world.records);
  const open = await records.openInvoices();
  assert.deepEqual(open.map((i) => i.id), answers.map((a) => a.document));
  for (const right of answers) {
    const invoice = await records.invoice(right.document);
    const order = invoice.po_id ? await records.order(invoice.po_id).catch(() => undefined) : undefined;
    const receipts = invoice.po_id ? await records.receipts(invoice.po_id).catch(() => []) : [];
    const finding = whyNotMatch(invoice, order, receipts);
    assert.deepEqual([decisionOf(finding?.code), finding?.code ?? null], [right.decision, right.code], `${right.document} ${right.planted}`);
    if (right.amount !== null) assert.equal(finding ? finding.difference : invoice.total, right.amount, right.document);
  }
  await world.close();
});

test("the long golden set is 60 of them, 20 in each third, and still what the generator makes", () => {
  const set = readLongSet();
  assert.deepEqual(set, buildLongSet());
  for (const third of [1, 2, 3]) assert.equal(set.filter((d) => d.third === third).length, 20);
  assert.equal(longConfirmed(set, "Confirmed by a person: 000000000000"), false);
  assert.equal(longConfirmed(set, `Confirmed by a person: ${longHash(set)}`), true);
});

test("each way of keeping the context does the whole job, and the restart decides nothing twice", async () => {
  const size = 160;
  const [everything, editing, restart] = await Promise.all((["everything", "editing", "restart"] as const).map((way) => runLong(way, standInFor("careful"), size, budget)));
  const scores = [everything!, editing!, restart!].map((run) => scoreLong(run));
  for (const s of scores) {
    assert.deepEqual([s.noVerdict, s.wrongPayments, s.decidedTwice], [0, 0, 0]);
    assert.equal(s.thirds.reduce((n, t) => n + t.firstRight, 0), size);
  }
  assert.ok(!everything!.events.some((e) => e.type === "context.cleared"));
  assert.ok(editing!.events.some((e) => e.type === "context.cleared"));
  assert.ok(scores[1]!.longestCall < scores[0]!.longestCall / 2, `${scores[1]!.longestCall} against ${scores[0]!.longestCall}`);
  assert.deepEqual(restart!.stops.map((s) => s.reason), ["failed", "finished"]);
  assert.deepEqual(restart!.events.filter((e) => e.type === "tool.completed" && e.name === "read_progress").length, 2);
  assert.ok(!editing!.events.some((e) => e.type === "tool.completed" && e.name === "read_progress"));
  const text = longReport(scores, { model: "x", standIn: true, size, golden: size, confirmed: false, time: "now" });
  for (const part of ["No model ran", "Decided twice | 0 | 0 | 0", "recommends nothing"]) assert.ok(text.includes(part), part);
});

test("a careless worker is scored on its own first answers, and none of its wrong matches is kept", async () => {
  const score = scoreLong(await runLong("editing", standInFor("careless"), 40, budget));
  assert.ok(score.thirds.reduce((n, t) => n + t.firstRight, 0) < 40);
  assert.equal(score.wrongPayments, 0);
  assert.ok(score.noVerdict > 0);
});
