import assert from "node:assert/strict";
import { test } from "node:test";
import { goldenCases } from "../src/cases.ts";
import { standInFor } from "../src/models.ts";
import { belowTarget } from "../src/summary.ts";
import { runCase } from "../src/worker.ts";
import { all, once } from "./whole-set.ts";

// careful.test.ts runs the same set with the published memory mounted.
test("the wipe test: without any memory the whole set still reaches every target", async () => {
  assert.deepEqual(belowTarget(await all("careful", []), once), []);
});

test("a run names the memory that it read, and flags the form that nobody has explained", async () => {
  const c = goldenCases().find((one) => one.id === "LT-G05")!;
  const outcome = await runCase(c, standInFor("careful"));
  assert.deepEqual(outcome.events.find((e) => e.type === "session.started")!.memory.map((m) => [m.owner, m.version]), [["stockroom", 1], ["org_lahore_traders", 1]]);
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.flagged.length, 1);
});
