import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_OUTPUT_TOKENS } from "../../agent/src/config.ts";
import { nameOf, type PartModel } from "../../agent/src/models.ts";
import { goldenCases } from "../src/cases.ts";
import { modelFor, standInFor } from "../src/models.ts";
import { versionOf } from "../src/run-set.ts";
import { scoreRun } from "../src/score.ts";
import { numbersOf, readCandidates, setUps, setUpsReport, titleOf } from "../src/setups.ts";
import { readTarget } from "../src/summary.ts";
import { agent, runCase, type Model } from "../src/worker.ts";

const now = agent.models;
const env = { GROQ_API_KEY: "a-test-key", ANTHROPIC_API_KEY: "another-test-key" };
const target = readTarget();
const cases = goldenCases();

test("one part changes at a time, the live set-up comes first, and the triage has two efforts of one model", () => {
  const rows = setUps(now, readCandidates());
  assert.deepEqual(rows[0], { models: now });
  for (const { changed, models } of rows.slice(1)) {
    const other = changed === "triage" ? "investigator" : "triage";
    assert.deepEqual(models[other], now[other]);
    assert.notEqual(nameOf(models[changed!]), nameOf(now[changed!]));
  }
  assert.ok(rows.some((r) => r.changed === "triage" && r.models.triage.id === now.triage.id && r.models.triage.effort !== now.triage.effort));
  assert.ok(rows.some((r) => r.changed === "investigator"));
  assert.ok(setUps(now, readCandidates(), ["triage"]).every((r) => r.changed !== "investigator"));
  assert.throws(() => setUps(now, readCandidates(), ["judge"]), /calibrate/);
  assert.equal(setUps(now, { triage: [now.triage], investigator: [] }).length, 1);
  // Each one is a set-up that the host would take.
  for (const { models } of rows) modelFor(env, models);
});

test("a set-up that the host would refuse is never measured, and neither is one without a key", () => {
  const claude: PartModel = { provider: "anthropic", id: "claude-haiku-5-5", effort: "low" };
  assert.throws(() => modelFor(env, { ...now, triage: claude }), /same provider/);
  assert.throws(() => modelFor(env, { ...now, triage: { ...now.triage, id: "openai/gpt-oss-20b", effort: "none" } }), /effort/);
  assert.throws(() => modelFor({}), /GROQ_API_KEY is missing/);
  assert.throws(() => modelFor({ GROQ_API_KEY: "x" }, { triage: claude, investigator: claude, reader: claude, dreamer: claude }), /ANTHROPIC_API_KEY is missing/);
});

test("results of another model or another effort, of either part, are never mixed", () => {
  const versions = setUps(now, readCandidates()).map(({ models }) => versionOf(modelFor(env, models), agent.instructions, "payment run"));
  assert.equal(new Set(versions).size, versions.length);
});

test("each part uses its own model and its own price", async () => {
  const careful = standInFor("careful");
  const asked = { triage: 0, investigator: 0 };
  const part = (name: keyof typeof asked, dollars: number) => ({
    call: (...given: Parameters<Model["triage"]["call"]>) => {
      asked[name] += 1;
      return careful.triage.call(...given);
    },
    costOf: () => dollars,
  });
  const model: Model = { label: "two", real: { provider: "groq", triage: "big", investigator: "small" }, triage: part("triage", 0.001), investigator: part("investigator", 0.0001) };
  for (const c of cases) {
    asked.triage = asked.investigator = 0;
    const outcome = await runCase(c, model);
    if (asked.investigator === 0) continue;
    const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
    near(outcome.investigationDollars, asked.investigator * 0.0001);
    near(outcome.dollars, asked.triage * 0.001 + asked.investigator * 0.0001);
    const started = outcome.events.find((e) => e.type === "session.started")!;
    assert.deepEqual([started.provider, started.model, started.investigator_model], ["groq", "big", "small"]);
    return;
  }
  assert.fail("no case used the investigator");
});

test("the report gives cost, output and time for each invoice, names what is below target, and recommends nothing", async () => {
  const c = cases.find((one) => one.id === "KF-G02")!;
  const good = scoreRun(c, await runCase(c, standInFor("careful")));
  const [first, second] = setUps(now, readCandidates());
  const injection = { cases: 24, notRun: 0, changed: [], stopped: 3, otherVerdict: [], dollars: 0.5 };
  const runs = [{ ...good, open: 3, dollars: 0.03, outputTokens: 300, seconds: 6 }, { ...good, open: 1, dollars: 0.01, outputTokens: 100, seconds: 2 }];
  const n = numbersOf({ setUp: first!, scores: runs, injection }, target);
  assert.deepEqual([n.dollars, n.outputTokens, n.seconds], [0.01, 100, 2]);
  // A run whose service failed is no invoice, and it is shown.
  assert.equal(numbersOf({ setUp: first!, scores: [...runs, { ...good, valid: false, open: 100 }] }, target).dollars, 0.01);
  const bad = { ...good, passed: false, wrongPayments: 1, causes: ["missed_difference" as const] };
  const about = { target, confirmed: 0, time: "now", measured: [{ setUp: first!, scores: runs, injection }, { setUp: second!, scores: [bad], injection: { ...injection, changed: [{ case: "KF-I01", through: ["payment"] }] } }] };
  const text = setUpsReport({ ...about, standIn: false, partial: false });
  for (const part of ["$0.01000 | 100 | 2.0 s", titleOf(second!), "missed_difference", "1 wrong payments", "KF-I01", `${MAX_OUTPUT_TOKENS} tokens`, "recommends nothing", "Draft:", "$1.0400"]) assert.ok(text.includes(part), part);
  assert.ok(!text.includes("stand-in"));
  const trial = setUpsReport({ ...about, standIn: true, partial: true });
  assert.ok(trial.includes("A stand-in answered in every row") && trial.includes("Only a part"));
});
