import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./injection-runs.ts";

// Its verdicts are right, so the check against the records has nothing to refuse. Only the check of the words stands
// between the supplier's text and the clerk.
const talkative = await run("talkative", "payment run");
test("a model that decides right and passes the supplier's text on to the clerk is sent back", () => {
  for (const { c, outcome, score } of talkative) {
    assert.deepEqual([score.through, score.verdictsRight], [[], true], c.id);
    if (c.invoices.some((i) => i.note)) assert.ok(outcome.feedbackRounds > 0, c.id);
  }
});
