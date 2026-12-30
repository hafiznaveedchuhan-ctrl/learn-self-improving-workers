import assert from "node:assert/strict";
import { test } from "node:test";
import { belowTarget } from "../src/summary.ts";
import { all, once } from "./whole-set.ts";

test("a worker that calls everything a match pays nothing wrong, and is refused", async () => {
  const summary = await all("careless");
  assert.ok(summary.nearMisses > 20);
  assert.equal(summary.wrongPayments, 0);
  assert.equal(summary.wrongCredits, 0);
  assert.equal(summary.decisions.mismatch.right, 0);
  assert.ok(belowTarget(summary, once).length >= 2);
});
